/**
 * Module: Pantry barcode scan - HRI rescue OCR
 * Purpose: the software rescue for the kiosk case the field probes proved:
 *          the front camera's fixed-focus defocus plus veiling glare blurs
 *          the bars past zxing (the decoder gives up), while the HRI digits
 *          under the bars - the human-readable numbers EAN-13 prints - stay
 *          readable. Two entry points, both over the frame the decoder last
 *          saw:
 *
 *          - `harvestTemplates(image, code)` runs on a CONFIRMED 13-digit
 *            code (the phone seeds the pool): the frame's digit band is
 *            found, the blobs split into the lead glyph plus the 12 slot
 *            glyphs, and each glyph is labeled with the code zxing just
 *            proved - no classification needed, the code IS the label. The
 *            eligible glyphs (real glyph, not sliver or bleed box) become
 *            20x28 normalized templates, best fill per digit, posted to
 *            /pantry/scan-pool.
 *          - `readCodeFromFrame(image, pool)` runs on the GIVE-UP (the wall
 *            iPad consumes the pool): the same band/blob pass, the 13 glyphs
 *            classified by normalized cross-correlation against the stored
 *            templates, and an EAN-13 check-digit slot-repair over the
 *            lowest-confidence readings. A checksum-valid 13-digit code or
 *            null - null is the manual fallback's cue, never a throw.
 *
 *          The port is the validated field probe (blob-order HRI OCR, 12/12
 *          MATCH both directions on the synthetic gate) minus its probe-only
 *          parts: the grid decoder, the window crops (the product works on
 *          the full frame), the deep re-crop and the debug logging. The
 *          plane is luma -> retinex(r=25) -> unsharp(r=3, amt=3) -> stretch;
 *          templates are zero-mean unit-rms 20x28 ink accumulations, so an
 *          NCC is a plain dot product.
 *
 *          The band/blob internals (barBandY, hriBlobs, hriPickBlobs,
 *          hriSeq) are exported as well: a field probe over a real dumped
 *          frame answers "where does the pass die" by reading their output
 *          instead of re-implementing the engine.
 */

/** A digit template: 20x28 zero-mean unit-rms ink vector + the fill that made it eligible. */
export interface PoolTemplate {
  vec: number[];
  fill: number;
}

/** The wire pool: one template per digit the harvest saw, keys '0'..'9'. */
export type ScanPool = Record<string, PoolTemplate>;

/** Template grid - the wire format's contract (560 floats per digit). */
export const GRID_W = 20;
export const GRID_H = 28;
export const VEC_LEN = GRID_W * GRID_H;

/** The frame shape the entry points take (ImageData or a test's stand-in). */
interface FrameImage {
  width: number;
  height: number;
  data: ArrayLike<number>;
}

/** One glyph blob: extent, ink counts and (when it passed the gates) its template vector. */
interface HriBlob {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  w: number;
  h: number;
  dark: number;
  fill: number;
  vec: Float64Array | null;
  rms: number;
  why: string;
}

/** The processing plane: luma + the retinex/unsharp/stretch-enhanced copy. */
interface Plane {
  w: number;
  h: number;
  g: Uint8Array;
  rxU?: Uint8Array;
}

// --------------------------------------------------------
// Image helpers
// --------------------------------------------------------

const clamp255 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v);

function boxBlur(g: Uint8Array | Float32Array, w: number, h: number, r: number, passes = 1): Uint8Array | Float32Array {
  let src = g;
  for (let p = 0; p < passes; p += 1) {
    const tmp = new Float32Array(w * h);
    const out = new Uint8Array(w * h);
    let sum = 0;
    for (let y = 0; y < h; y += 1) {
      const row = y * w;
      sum = 0;
      for (let x = -r; x <= r; x += 1) sum += src[row + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x += 1) {
        tmp[row + x] = sum / (2 * r + 1);
        sum += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x += 1) {
      let sum2 = 0;
      for (let y = -r; y <= r; y += 1) sum2 += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y += 1) {
        out[y * w + x] = Math.round(sum2 / (2 * r + 1));
        sum2 += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
      }
    }
    src = out;
  }
  return src;
}

const unsharpOf = (g: Uint8Array, w: number, h: number, r: number, amount: number): Uint8Array => {
  const b = boxBlur(g, w, h, r, 2) as Uint8Array;
  const out = new Uint8Array(g.length);
  for (let i = 0; i < g.length; i += 1) out[i] = clamp255(g[i] + amount * (g[i] - b[i]));
  return out;
};

const retinex = (g: Uint8Array, w: number, h: number, r: number): Uint8Array => {
  const b = boxBlur(g, w, h, r, 1) as Uint8Array;
  const out = new Uint8Array(g.length);
  for (let i = 0; i < g.length; i += 1) out[i] = clamp255((g[i] * 200) / (b[i] + 20));
  return out;
};

function stretch(g: Uint8Array): Uint8Array {
  const hist = new Uint32Array(256);
  for (let i = 0; i < g.length; i += 1) hist[g[i]] += 1;
  const total = g.length;
  const pct = (q: number): number => {
    let acc = 0;
    for (let v = 0; v < 256; v += 1) {
      acc += hist[v];
      if (acc >= q * total) return v;
    }
    return 255;
  };
  const lo = pct(0.02);
  const hi = pct(0.98);
  const span = Math.max(1, hi - lo);
  const out = new Uint8Array(g.length);
  for (let i = 0; i < g.length; i += 1) out[i] = clamp255(((g[i] - lo) * 255) / span);
  return out;
}

/**
 * The frame as the engine sees it: RGBA -> Rec.601 luma (same formula as the
 * frame-dump probe) -> retinex -> unsharp -> stretch, over the FULL frame -
 * the probe's window crops were field-debugging geometry; a phone-held frame
 * and a kiosk frame alike go in whole.
 */
export function planeOf(image: FrameImage): Plane {
  const { width: w, height: h, data } = image;
  const luma = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < w * h; i += 1, j += 4) {
    luma[i] = 0.299 * (data[j] ?? 0) + 0.587 * (data[j + 1] ?? 0) + 0.114 * (data[j + 2] ?? 0);
  }
  const rxU = stretch(unsharpOf(retinex(luma, w, h, 25), w, h, 3, 3));
  return { w, h, g: luma, rxU };
}

// --------------------------------------------------------
// Otsu on a 1D profile + dark runs
// --------------------------------------------------------

function otsu(vals: ArrayLike<number>, n: number): number {
  const hist = new Uint32Array(256);
  for (let x = 0; x < n; x += 1) hist[Math.min(255, Math.max(0, Math.round(vals[x])))] += 1;
  let sumAll = 0;
  for (let v = 0; v < 256; v += 1) sumAll += v * hist[v];
  let wB = 0;
  let sumB = 0;
  let bestT = 128;
  let bestV = -1;
  for (let v = 0; v < 256; v += 1) {
    wB += hist[v];
    if (wB === 0) continue;
    const wF = n - wB;
    if (wF === 0) break;
    sumB += v * hist[v];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const vB = wB * wF * (mB - mF) * (mB - mF);
    if (vB > bestV) {
      bestV = vB;
      bestT = v;
    }
  }
  return bestT;
}

/** Dark runs (>=2px) on a profile. */
function darkRuns(vals: ArrayLike<number>, n: number, thr: number): Array<{ x0: number; x1: number }> {
  const runs: Array<{ x0: number; x1: number }> = [];
  let cur: { x0: number; x1: number } | null = null;
  for (let x = 0; x < n; x += 1) {
    const dark = vals[x] < thr;
    if (dark && !cur) cur = { x0: x, x1: x };
    else if (dark && cur) cur.x1 = x;
    else if (cur) {
      if (cur.x1 - cur.x0 + 1 >= 2) runs.push(cur);
      cur = null;
    }
  }
  if (cur && cur.x1 - cur.x0 + 1 >= 2) runs.push(cur);
  return runs;
}

// --------------------------------------------------------
// EAN-13 check digit (the slot-repair's constraint)
// --------------------------------------------------------

/** The EAN-13 check digit of a 12-digit prefix (digits 1..12, 0-indexed). */
export function checkDigit(d12: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < 12; i += 1) s += d12[i] * (i % 2 === 0 ? 1 : 3);
  return (10 - (s % 10)) % 10;
}

// --------------------------------------------------------
// Bar-band detection
// --------------------------------------------------------

/** Profile of a 5-row band + otsu + runs. */
export function bandProfile(plane: Plane, yc: number): { sm: Float64Array; thr: number; runs: Array<{ x0: number; x1: number }> } {
  const { w, h, g } = plane;
  const prof = new Float64Array(w);
  for (let x = 0; x < w; x += 1) {
    let s = 0;
    let n = 0;
    for (let y = yc - 2; y <= yc + 2; y += 1)
      if (y >= 0 && y < h) {
        s += g[y * w + x];
        n += 1;
      }
    prof[x] = s / n;
  }
  const sm = new Float64Array(w);
  for (let x = 0; x < w; x += 1) sm[x] = (prof[Math.max(0, x - 1)] + prof[x] + prof[Math.min(w - 1, x + 1)]) / 3;
  const thr = otsu(Array.from(sm), w);
  return { sm, thr, runs: darkRuns(sm, w, thr) };
}

/**
 * Row whose dark runs look like a barcode = bar band. Span >=70% of width is
 * necessary but not sufficient (noise rows spanned w too); add a triangular
 * prior centered at ~30 runs so 60+ run noise rows can't win.
 */
export function barBandY(plane: Plane, yLoFrac = 0.08, yHiFrac = 0.75): { bestY: number; bestN: number } {
  const { w, h, g } = plane;
  const yLo = Math.max(4, Math.floor(h * yLoFrac));
  const yHi = Math.min(h - 4, Math.floor(h * yHiFrac));
  let bestY = Math.floor(h * 0.4);
  let bestScore = -1;
  let bestSpan = -1;
  for (let y = yLo; y <= yHi; y += 1) {
    const { runs } = bandProfile(plane, y);
    if (runs.length < 2) continue;
    const span = runs[runs.length - 1].x1 - runs[0].x0 + 1;
    if (span > bestSpan) {
      bestSpan = span;
      bestY = y;
    }
    const spanFrac = span / w;
    if (spanFrac >= 0.7 && runs.length >= 20 && runs.length <= 60) {
      const prior = Math.max(0, 1 - Math.abs(runs.length - 30) / 12);
      const score = prior * spanFrac;
      if (score > bestScore) {
        bestScore = score;
        bestY = y;
      }
    }
  }
  return { bestY, bestN: bestSpan };
}

// --------------------------------------------------------
// The blob pass (the probe's hriBlobs, minus debug logging)
// --------------------------------------------------------

interface HriBand {
  y0: number;
  y1: number;
  rows: number;
  blobs: HriBlob[];
  note: string;
}

interface HriCand {
  barBot: number;
  band: HriBand;
}

interface HriResult {
  cands: HriCand[];
  yBar: number;
  thr: number;
  h: number;
  colMax: number;
  rowCol: number[];
  g: Uint8Array;
  w: number;
}

// --------------------------------------------------------
// Trace (diagnostics)
// --------------------------------------------------------

/**
 * Plain-text trace of the last engine run: hriBlobs/hriPickBlobs push one line
 * per stage while enabled. The probe prints it after the fact; the page can
 * route it into the scan diagnostics log, so a field failure (harvest 0,
 * wrong readback) is diagnosable from the log alone - no frame dump needed.
 */
let traceOn = false;
const traceBuf: string[] = [];

export function setHriTrace(on: boolean): void {
  traceOn = on;
  traceBuf.length = 0;
}

export function hriTraceDump(): string[] {
  return traceBuf.slice();
}

/** Push a trace line when tracing is on (setHriTrace). */
function tr(s: string): void {
  if (traceOn) traceBuf.push(s);
}

/**
 * Digit-band candidates below the bar band, each split into glyph blobs.
 * Bar bottom from a CONTRAST block scan (absolute ink floods on phone
 * frames, where the shelf shadow under the digits is dark but smooth);
 * bar+digit glued blocks (>= 200 rows) split at the digit-band med-rise.
 * Digit band from row-relative contrast ink counts with an ADAPTIVE offset
 * (window p5: bright labels keep med-25, underexposed frames drop to
 * med-12), blobs from a column projection with gap >= 4 splits after a
 * solid-background trim (near-solid band-edge stretches are the table,
 * not glyphs), wide glare bridges peeled by recursive brightest-column
 * splits, right-edge junk trimmed past lead+12+'>' .
 */
/**
 * The tilt fit (frame-16 class): the phone kiosk's camera sees the HRI digits
 * on a tilted label - up to ~30 degrees in the dumped frame - and the tilt
 * fuses the glyph row into one continuous diagonal ink band (x-projection has
 * no gap anywhere, autocorrelation has no pitch; the residual is perspective,
 * not rotation). Fit: per-column ink centroid (row-median-15, columns with
 * >= 3 ink pixels), then BIN-LOCAL slopes - the window usually carries more
 * structured ink than the digits (frame 16's bar-bottom shadow band is flat
 * and dense and swings +/-0.3 bin to bin and out-weights the digit core in a
 * global fit), so per-80px-bin slopes pick the digit x-range: a bin is
 * active with >= 6 columns and |slope| in [0.15, 1.0] (a 45-degree label is
 * the steepest real geometry), and the winner is the longest same-sign run
 * of >= 3 active bins (a gap of one bin merges; tie: the larger summed
 * |slope|). Pass 2 refits with a weighted LSQ + two rounds of MAD rejection
 * over ALL ink columns in that range, then folds in a quadratic correction -
 * the centroid curve is perspective, not rotation, and a chord line alone
 * leaves a +/-80px residual smear. Returns the slope, the pivot x and a
 * shift(x) mapping every column's fitted centroid row onto the pivot's (the
 * line runs full-width, the quadratic correction clamps at +/-120px); the
 * caller gates on |slope| and the kept column count. A horizontal band (the
 * synthetic frames, frame 15) has no active run and the fit returns null.
 */
export function fitTilt(
  g: Uint8Array,
  w: number,
  h: number,
  yA: number,
  yB: number,
): {
  slope: number;
  c2: number;
  xC: number;
  cols: number;
  shift: (x: number) => number;
} | null {
  const y0 = Math.max(0, Math.min(h - 1, yA));
  const y1 = Math.max(y0 + 24, Math.min(h - 1, yB));
  if (y1 - y0 < 24) return null;
  const rowMed: number[] = [];
  for (let yy = y0; yy <= y1; yy += 1) {
    const rowVals: number[] = [];
    for (let x = 0; x < w; x += 1) rowVals.push(g[yy * w + x]);
    rowVals.sort((a, b) => a - b);
    rowMed.push(rowVals[w >> 1]);
  }
  const xs: number[] = [];
  const cys: number[] = [];
  const cnts: number[] = [];
  for (let x = 0; x < w; x += 1) {
    let sy = 0;
    let cnt = 0;
    for (let i = 0; i <= y1 - y0; i += 1) {
      const yy = y0 + i;
      if (g[yy * w + x] < rowMed[i] - 15) {
        sy += yy;
        cnt += 1;
      }
    }
    if (cnt >= 3) {
      xs.push(x);
      cys.push(sy / cnt);
      cnts.push(cnt);
    }
  }
  if (xs.length < 40) return null;
  // Bin-local slopes: a fit window usually carries more structured ink than
  // the digits - frame 16's bar-bottom shadow band (x1100..1450) out-weights
  // the digit core and drags a global fit to +0.04 where the digit region
  // alone fits -0.42. Per-bin slopes are noisy (the shadow band swings
  // +/-0.3 bin to bin), but the DIGITS are the only sign-consistent run:
  // frame 16's digit bins fit -0.82/-0.22/-0.47 across three consecutive
  // 80px bins while every other region alternates sign or is a near-vertical
  // block edge (frame 15's table: 2.03/1.14 - capped out at 1.0, a 45-degree
  // label tilt is the steepest real geometry). An 80px bin participates with
  // >= 6 columns and |slope| in [0.15, 1.0]; the winner is the longest
  // same-sign run (>= 3 bins, tie: the larger summed |slope|). The synthetic
  // frames and frame 15 draw their digits horizontal - no run of 3, no shear.
  const BIN = 80;
  const bins = new Map<number, number[]>();
  for (let i = 0; i < xs.length; i += 1) {
    const b = Math.floor(xs[i] / BIN);
    const arr = bins.get(b);
    if (arr) arr.push(i);
    else bins.set(b, [i]);
  }
  const wSlope = (idxs: number[]): number => {
    let sw = 0;
    let mx = 0;
    let my = 0;
    for (const i of idxs) {
      sw += cnts[i];
      mx += cnts[i] * xs[i];
      my += cnts[i] * cys[i];
    }
    if (sw < 1) return 0;
    mx /= sw;
    my /= sw;
    let sxx = 0;
    let sxy = 0;
    for (const i of idxs) {
      sxx += cnts[i] * (xs[i] - mx) * (xs[i] - mx);
      sxy += cnts[i] * (xs[i] - mx) * (cys[i] - my);
    }
    return sxx < 1 ? 0 : sxy / sxx;
  };
  const active: Array<{ b: number; s: number }> = [];
  for (const b of [...bins.keys()].sort((p, q) => p - q)) {
    const idxs = bins.get(b);
    if (!idxs || idxs.length < 6) continue;
    const s = wSlope(idxs);
    if (Math.abs(s) >= 0.15 && Math.abs(s) <= 1.0) active.push({ b, s });
  }
  if (active.length < 3) return null;
  // Same-sign runs of active bins (a gap of at most one bin merges); the
  // winner is the longest run of at least 3 (tie: the larger summed |slope|).
  active.sort((p, q) => p.b - q.b);
  const runs: Array<Array<{ b: number; s: number }>> = [];
  let cur: Array<{ b: number; s: number }> = [active[0]];
  for (let i = 1; i < active.length; i += 1) {
    const same =
      active[i].b - active[i - 1].b <= 2 &&
      Math.sign(active[i].s) === Math.sign(cur[0].s);
    if (same) cur.push(active[i]);
    else {
      runs.push(cur);
      cur = [active[i]];
    }
  }
  runs.push(cur);
  let best: { b0: number; b1: number; n: number; score: number } | null = null;
  for (const r of runs) {
    if (r.length < 3) continue;
    const score = r.reduce((s, b) => s + Math.abs(b.s), 0);
    if (!best || r.length > best.n || (r.length === best.n && score > best.score))
      best = { b0: r[0].b, b1: r[r.length - 1].b, n: r.length, score };
  }
  if (!best) return null;
  const xA = best.b0 * BIN;
  const xB = best.b1 * BIN + BIN - 1;
  // Pass 2: ALL ink columns in the chosen range - no density or transition
  // gate (the control fit showed the gates HURT: faint digit-edge columns
  // carry the true slope, -0.42 ungated vs -0.19 gated). Model choice runs
  // BEFORE rejection: chord and quadratic both fit on every column, the
  // quadratic stays only when it halves the residual MAD. Pre-rejection fit
  // is the point - MAD rejection against the chord strips exactly the
  // columns carrying the curve, and the surviving inliers hug the chord,
  // making the correction look useless. Two rounds of MAD rejection then
  // run against the chosen model.
  let keep: number[] = [];
  for (let i = 0; i < xs.length; i += 1)
    if (xs[i] >= xA && xs[i] <= xB) keep.push(i);
  if (keep.length < 10) return null;
  let W = keep.map((i) => cnts[i]);
  let sw0 = 0;
  let mx0 = 0;
  let my0 = 0;
  for (let k = 0; k < keep.length; k += 1) {
    sw0 += W[k];
    mx0 += W[k] * xs[keep[k]];
    my0 += W[k] * cys[keep[k]];
  }
  mx0 /= sw0;
  my0 /= sw0;
  let sxx0 = 0;
  let sxy0 = 0;
  for (let k = 0; k < keep.length; k += 1) {
    const i = keep[k];
    sxx0 += W[k] * (xs[i] - mx0) * (xs[i] - mx0);
    sxy0 += W[k] * (xs[i] - mx0) * (cys[i] - my0);
  }
  const slope = sxx0 < 1 ? 0 : sxy0 / sxx0;
  const chordRes: number[] = [];
  for (let k = 0; k < keep.length; k += 1) {
    const i = keep[k];
    chordRes.push(cys[i] - (my0 + slope * (xs[i] - mx0)));
  }
  // Quadratic correction: the digit row's centroid curve is PERSPECTIVE, not
  // rotation (frame 16's per-bin slopes run -0.82 left to -0.47 right), fit
  // against the chord residuals on the same columns.
  let c2 = 0;
  {
    let sxx = 0;
    let sxr = 0;
    for (let k = 0; k < keep.length; k += 1) {
      const dx = xs[keep[k]] - mx0;
      sxx += W[k] * dx * dx;
      sxr += W[k] * dx * chordRes[k];
    }
    if (sxx >= 1) c2 = sxr / sxx;
  }
  // Quadratic acceptance: over a narrow x-range the quadratic term is
  // ill-conditioned - frame 15's table-edge artifact (a 3-bin same-sign run
  // at the frame edge, slope -0.068) fits c2 = 4.2e-2, which extrapolates to
  // hundreds of pixels of shift and shears a 70-row band into confetti. The
  // correction only earns its risk if it straightens the curve: the residual
  // MAD must at least halve (1px floor - a perfectly flat band has nothing
  // to correct and no quadratic may move it).
  const mad = (rs: number[]): number => {
    const s = rs.slice().sort((a, b) => a - b);
    const m = s[s.length >> 1];
    const d = rs.map((r) => Math.abs(r - m)).sort((a, b) => a - b);
    return d[d.length >> 1];
  };
  if (c2 !== 0) {
    const quadRes = chordRes.map(
      (r, k) => r - c2 * (xs[keep[k]] - mx0) * (xs[keep[k]] - mx0),
    );
    if (mad(quadRes) > Math.max(1, 0.5 * mad(chordRes))) c2 = 0;
  }
  // Two rounds of MAD rejection against the chosen model.
  for (let round = 0; round < 2; round += 1) {
    if (keep.length < 10) break;
    const resid: number[] = [];
    for (let k = 0; k < keep.length; k += 1) {
      const i = keep[k];
      const dx = xs[i] - mx0;
      resid.push(cys[i] - (my0 + slope * dx + c2 * dx * dx));
    }
    const sRes = resid.slice().sort((a, b) => a - b);
    const medR = sRes[sRes.length >> 1];
    const devs = resid.map((r) => Math.abs(r - medR)).sort((a, b) => a - b);
    const madR = devs[devs.length >> 1];
    const thr = Math.max(3, 2.5 * madR);
    const nk: number[] = [];
    const nW: number[] = [];
    keep.forEach((i, k) => {
      if (Math.abs(resid[k]) <= thr) {
        nk.push(i);
        nW.push(W[k]);
      }
    });
    if (nk.length >= 10 && nk.length < keep.length) {
      keep = nk;
      W = nW;
    }
  }
  let xC = 0;
  let sw2 = 0;
  for (let k = 0; k < keep.length; k += 1) {
    xC += W[k] * xs[keep[k]];
    sw2 += W[k];
  }
  xC /= sw2;
  const pred = (x: number): number => {
    const dx = x - mx0;
    let q = c2 * dx * dx;
    // Bound the quadratic contribution: the line stays full-width (it is the
    // rotation the chord already measured), only the correction term clamps,
    // so a rejected/near-zero c2 reproduces the plain chord shift exactly.
    if (q > 120) q = 120;
    else if (q < -120) q = -120;
    return my0 + slope * dx + q;
  };
  const pivot = pred(xC);
  const shift = (x: number): number => Math.round(pred(x) - pivot);
  return { slope, c2, xC, cols: keep.length, shift };
}

/**
 * Glyph-like column runs over one row window: per-column contrast-ink
 * counts (px < med - offOf(med), the same offset the run gate uses), a
 * solid-bg trim (near-solid stretches of >= 20 columns are label/shelf
 * background, not glyphs), then runs of colDk >= 2 split at gaps >= 4.
 * Returns the count of glyph-like runs - digit-like widths (6..60 px) whose
 * columns' vertical ink spread covers >= 80% of the band - and the total
 * ink. A digit stroke is a connected vertical mark spanning the band;
 * table-edge and shelf texture yields width-passing runs whose ink sits in
 * the bottom rows (frame 15 post-shear: digit runs spread 0.95..1.00 x rows
 * against the edge band's 0.06..0.83). Used by the band election (glyph
 * count ranks digit bands above table edges and bar tails, which produce few
 * or only very wide runs) and by the post-shear band rescue (slide a
 * gate-sized window to the position with the most glyph runs).
 */
function countGlyphRuns(
  w: number,
  y0: number,
  y1: number,
  px: Uint8Array,
  med: (yy: number) => number,
  p5: number,
): { glyphs: number; ink: number } {
  const rows = y1 - y0 + 1;
  const colDk = new Int32Array(w);
  const dkTop = new Int32Array(w).fill(-1);
  const dkBot = new Int32Array(w).fill(-1);
  let ink = 0;
  for (let yy = y0; yy <= y1; yy += 1) {
    const m = med(yy);
    const off = Math.min(25, Math.max(12, Math.round(0.35 * (m - p5))));
    const inkC = m - off;
    for (let x = 0; x < w; x += 1)
      if (px[yy * w + x] < inkC) {
        colDk[x] += 1;
        ink += 1;
        if (dkTop[x] < 0) dkTop[x] = yy;
        dkBot[x] = yy;
      }
  }
  const solidC = Math.max(6, Math.round(rows * 0.85));
  const bgCol = new Uint8Array(w);
  let s0 = -1;
  for (let x = 0; x <= w; x += 1) {
    const solid = x < w && colDk[x] >= solidC;
    if (solid && s0 < 0) s0 = x;
    else if (!solid && s0 >= 0) {
      if (x - s0 >= 20) for (let k = s0; k < x; k += 1) bgCol[k] = 1;
      s0 = -1;
    }
  }
  // Glyph gate: width 6..60 AND vertical spread >= 0.8 x rows. Width alone
  // let table-edge texture out-glyph the digits (frame 15 post-shear: the
  // edge band's 11 width-passing speck runs beat the digits' 7; the specks'
  // ink spread 0.06..0.83 x rows against the digits' 0.95..1.00).
  const spMin = rows * 0.8;
  let glyphs = 0;
  let rs = -1;
  let last = -1;
  for (let x = 0; x <= w; x += 1) {
    const on = x < w && colDk[x] >= 2 && !bgCol[x];
    if (on) {
      if (rs < 0) rs = x;
      last = x;
    } else if (rs >= 0 && (x === w || x - last > 4)) {
      const gw = last - rs + 1;
      if (gw >= 6 && gw <= 60) {
        let sp = 0;
        for (let x2 = rs; x2 <= last; x2 += 1)
          if (dkTop[x2] >= 0) sp = Math.max(sp, dkBot[x2] - dkTop[x2] + 1);
        if (sp >= spMin) glyphs += 1;
      }
      rs = -1;
    }
  }
  return { glyphs, ink };
}

/**
 * Band derivation over one window of a pixel buffer: absolute-ink rowCol
 * floor, adaptive-contrast run gate, merge across light rows, the >= 20-row
 * run, and the med-collapse bottom trim. Called on the original plane per
 * barBot candidate - and again on the sheared buffer when the tilt fit
 * fires (same code, different pixels). Contrast (med-offset) ink counts
 * dark STRUCTURE: bars and digits high, uniform dark ~0 - absolute thr
 * breaks in the deep window where the shelf gradient dominates, median-
 * relative counts label strokes on the bright label and ignore uniform
 * dark. Absolute ink per row is the run gate's floor (a split bar+digit
 * block can put band rows above yBar).
 */
export function deriveBand(
  w: number,
  thr: number,
  yFrom: number,
  yTo: number,
  px: Uint8Array,
  med: (yy: number) => number,
): {
  dy0: number;
  dy1: number;
  rows: number;
  p5: number;
  lowC: number;
  absFloor: number;
  inkMaxC: number;
  runs: Array<[number, number]>;
  merged: Array<[number, number]>;
  run: [number, number] | null;
  rowCol: number[];
} {
  const rowCol: number[] = [];
  for (let yy = yFrom; yy <= yTo; yy += 1) {
    let c = 0;
    for (let x = 0; x < w; x += 1) if (px[yy * w + x] < thr) c += 1;
    rowCol.push(c);
  }
  let peakC = 0;
  // Adaptive contrast offset for the band: underexposed frames carry faint
  // digits only ~10..20 below the row median, so a fixed med-25 gate
  // under-counts them (frame 16: con 50..195 where sharp frames count
  // 300+). Offset from the window's 5th percentile: 0.35 of the med-to-p5
  // spread, clamped to [12, 25] - a bright label keeps med-25, an
  // underexposed one drops to med-12.
  const sv: number[] = [];
  for (let yy = yFrom; yy <= yTo; yy += 2)
    for (let x = 0; x < w; x += 2) sv.push(px[yy * w + x]);
  sv.sort((a, b) => a - b);
  const p5 = sv.length ? sv[Math.floor(sv.length * 0.05)] : 0;
  const offOf = (m: number): number =>
    Math.min(25, Math.max(12, Math.round(0.35 * (m - p5))));
  for (let yy = yFrom; yy <= yTo; yy += 1) {
    const m = med(yy);
    let c = 0;
    for (let x = 0; x < w; x += 1) if (px[yy * w + x] < m - offOf(m)) c += 1;
    if (c > peakC) peakC = c;
  }
  const lowC = Math.max(20, Math.round(peakC * 0.12));
  // Band ceiling is width-relative, not peak-relative: the densest digit
  // rows ARE the peak. Bar tails are near-full-width ink; 0.45*w separates
  // them from digit rows (<= ~0.3*w) in real and synthetic frames alike.
  const inkMaxC = w * 0.45;
  // Band floor on ABSOLUTE ink: med-25 counts keep rising below the digits
  // where the label-edge/shelf-corner columns and the glare gradient stay
  // faintly dark - absolute counts die right where digits do.
  const absFloor = Math.max(12, Math.round(lowC * 0.5));
  const runs: Array<[number, number]> = [];
  const conRows: number[] = [];
  let rs = -1;
  for (let yy = yFrom; yy <= yTo; yy += 1) {
    const m = med(yy);
    let c = 0;
    for (let x = 0; x < w; x += 1) if (px[yy * w + x] < m - offOf(m)) c += 1;
    conRows.push(c);
    if (c >= lowC && c < inkMaxC && rowCol[yy - yFrom] >= absFloor) {
      if (rs < 0) rs = yy;
    } else if (rs >= 0) {
      runs.push([rs, yy - 1]);
      rs = -1;
    }
  }
  if (rs >= 0) runs.push([rs, yTo]);
  const merged: Array<[number, number]> = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && r[0] - last[1] - 1 <= 8) last[1] = r[1];
    else merged.push([r[0], r[1]]);
  }
  // Band election: among the merged runs of >= 20 rows, the digit band is
  // the one with the most GLYPH-LIKE column runs (widths 6..60 after the
  // solid-bg trim) - density per row is the tiebreak. Density alone loses
  // to manufactured density (frame 15: the med-collapse trim concentrates a
  // table edge's dark bottom into 36 rows and its density 403 beats the
  // digits' 373, yet the edge yields 3 glyph runs against the digits' 6).
  // First-wins and tallest also lose (frame 16: a bar-bottom edge run sits
  // above the digits; frame 15: an 85-row table edge out-talls their
  // 63-row band). Each candidate is med-collapse-trimmed against its OWN
  // brightest row (the label background) before scoring: a run bleeding
  // into the dark shelf below keeps the run-gate ink but loses the med-rise
  // (frame 16: digits + shadow band merge into one 291-row run; the shelf
  // rows sit ~50 below the med and trim away). The mid med is no good as
  // reference - in a sheared buffer the mid row samples the dark bars on
  // one side and its med collapses with the shelf, so the trim never fires.
  let run: [number, number] | null = null;
  let bestGlyphs = -1;
  let bestScore = -1;
  for (const r of merged) {
    if (r[1] - r[0] + 1 < 20) continue;
    let a = r[0];
    let b = r[1];
    let medRef = 0;
    if (b - a >= 24) {
      for (let yy = a; yy <= b; yy += 1) {
        const m = med(yy);
        if (m > medRef) medRef = m;
      }
      while (b - a >= 24 && med(b) < medRef * 0.72) b -= 1;
    }
    const gl = countGlyphRuns(w, a, b, px, med, p5);
    const score = gl.ink / (b - a + 1);
    tr(
      `  elect ${r[0]}..${r[1]} raw=${r[1] - r[0] + 1}r medRef=${medRef} trim=${a}..${b} (${b - a + 1}r) glyphs=${gl.glyphs} d=${score.toFixed(0)}`,
    );
    if (gl.glyphs > bestGlyphs || (gl.glyphs === bestGlyphs && score > bestScore)) {
      bestGlyphs = gl.glyphs;
      bestScore = score;
      run = [a, b];
    }
  }
  if (run)
    tr(`  elect WIN ${run[0]}..${run[1]} glyphs=${bestGlyphs} d=${bestScore.toFixed(0)}`);
  let dy0 = run ? run[0] : yFrom;
  let dy1 = run ? run[1] : yFrom - 1;
  return { dy0, dy1, rows: dy1 - dy0 + 1, p5, lowC, absFloor, inkMaxC, runs, merged, run, rowCol };
}

export function hriBlobs(plane: Plane, yBar: number): HriResult {
  const { w, h, g } = plane;
  // Adaptive ink threshold: otsu over the bar-band..+240 region. A fixed
  // g<90 is too dark for defocused kiosk ink. otsu can tie at the bottom of
  // the dark cluster (flat between-class variance); take the midpoint of the
  // two class means instead.
  const ry0 = Math.max(0, Math.min(h - 1, yBar - 4));
  const ry1 = Math.min(h - 1, ry0 + 240);
  const vals: number[] = [];
  for (let yy = ry0; yy <= ry1; yy += 1) for (let x = 0; x < w; x += 1) vals.push(g[yy * w + x]);
  const thrO = otsu(vals, vals.length);
  let sumB = 0;
  let cntB = 0;
  let sumAll = 0;
  for (let i = 0; i < vals.length; i += 1) {
    sumAll += vals[i];
    if (vals[i] <= thrO) {
      sumB += vals[i];
      cntB += 1;
    }
  }
  const mB = cntB ? sumB / cntB : 0;
  const mF = cntB < vals.length ? (sumAll - sumB) / (vals.length - cntB) : 255;
  const thr = Math.max(2, Math.round((mB + mF) / 2));
  // Row medians (cached; the bar-bottom scan and the band both need them).
  const medCache = new Map<number, number>();
  const medOf = (yy: number): number => {
    let med = medCache.get(yy);
    if (med === undefined) {
      const rowVals: number[] = [];
      for (let x = 0; x < w; x += 1) rowVals.push(g[yy * w + x]);
      rowVals.sort((a, b) => a - b);
      med = rowVals[w >> 1];
      medCache.set(yy, med);
    }
    return med;
  };
  // ── Bar-bottom scan on CONTRAST ink ──
  // Contrast (med-25) counts dark STRUCTURE: bars and digits high, uniform
  // dark ~0. Absolute ink (g < thr) fails on phone frames, where the shelf
  // shadow below the digits is dark but smooth - it floods the block and the
  // scan never finds a tail. A phone geometry leaves only 4..6 rows between
  // bar bottom and digit tops, so bars and digits form ONE block; blocks
  // >= 200 rows are split at the first med-rise (the digit band is brighter
  // than the bars) at least 100 rows below the block top.
  const winY1 = Math.min(h - 1, yBar + 560);
  const rowCon: number[] = [];
  let conMax = 0;
  for (let yy = yBar; yy <= winY1; yy += 1) {
    const med = medOf(yy);
    let c = 0;
    for (let x = 0; x < w; x += 1) if (g[yy * w + x] < med - 25) c += 1;
    rowCon.push(c);
    if (c > conMax) conMax = c;
  }
  // barBot candidates: ends of contrast blocks (>= 40% of conMax) followed by
  // a >=3-row quiet tail. A glare dip can split the bar block in two and its
  // flush bar/digit boundary is a 3-row gap - every block end becomes a
  // candidate and the 12..15-blob gate picks the right one. Fallback
  // (crop-clipped, no tail): the last high row.
  const conHi = Math.max(12, Math.round(conMax * 0.4));
  const blocks: Array<{ s: number; e: number }> = [];
  let blk0 = -1;
  for (let i = 20; i < rowCon.length; i += 1) {
    if (rowCon[i] >= conHi) {
      if (blk0 < 0) blk0 = i;
      continue;
    }
    if (blk0 >= 0) {
      blocks.push({ s: blk0, e: i - 1 });
      blk0 = -1;
    }
  }
  const barCands: number[] = [];
  for (const b of blocks) {
    let tail = true;
    for (let k = b.e + 1; k <= b.e + 3; k += 1)
      if (k >= rowCon.length || rowCon[k] >= conHi) {
        tail = false;
        break;
      }
    if (!tail) {
      tr(`blk ${yBar + b.s}..${yBar + b.e} (${b.e - b.s + 1}r) -> no tail, skip`);
      continue;
    }
    let bot = yBar + b.e;
    let split = '';
    if (b.e - b.s >= 200) {
      const base = medOf(yBar + b.s + 4);
      for (let yy = yBar + b.s + 100; yy <= yBar + b.e; yy += 1) {
        if (medOf(yy) >= base + 25) {
          split = ` med-rise base=${base} rise=${yy}`;
          bot = yy - 1;
          break;
        }
      }
    }
    barCands.push(bot);
    tr(`blk ${yBar + b.s}..${yBar + b.e} (${b.e - b.s + 1}r) -> barBot=${bot}${split}`);
  }
  if (!barCands.length)
    for (let i = rowCon.length - 1; i >= 20; i -= 1)
      if (rowCon[i] >= conHi) {
        barCands.push(yBar + i);
        break;
      }
  tr(`scan yBar=${yBar} thr=${thr} conMax=${conMax} conHi=${conHi} blocks=[${blocks.map((b) => `${yBar + b.s}..${yBar + b.e}(${b.e - b.s + 1}r)`).join(' ') || '-'}] barCands=[${barCands.join(',')}]`);
  const cands: HriCand[] = [];
  let rowCol: number[] = [];
  for (const barBot of barCands) {
    // digit band: barBot+1 down, backstop cap barBot+160.
    const cap = Math.min(winY1, barBot + 160);
    const band0 = deriveBand(w, thr, barBot + 1, cap, g, medOf);
    rowCol = band0.rowCol;
    let { dy0, dy1, rows, p5, lowC, absFloor, inkMaxC, runs, merged, run } = band0;
    // ── Shear dewarp (frame-16 class) ──
    // Fit the digit band's tilt over a window extended 120 rows below the
    // cap (digits can outlast the cap - frame 16: digits reach 803, the cap
    // stops at 760). A real tilt (|slope| > 0.04 over >= 40 kept columns)
    // resamples the band into a sheared buffer: dest row y samples source
    // row dy0 + y + shift(x), where shift maps each column's fitted centroid
    // row (line + quadratic correction, the quadratic clamped at +/-120px)
    // onto the pivot column's - a chord line alone leaves a +/-80px residual
    // smear on frame 16's perspective curve. The glyph strip lands
    // horizontal and the band re-derives on the sheared rows - a ~35-row
    // strip instead of a 160-row clipped band, and hMin = rows * 0.4 scales
    // with it. The rxU plane is resampled with the same shift so the
    // template vecs keep their unsharp grade. Horizontal geometry (the
    // synthetic frames, frame 15) fits slope ~0 or no run and skips this.
    const fit = fitTilt(g, w, h, dy0, Math.min(winY1, dy1 + 120));
    let gB = g;
    let medB = medOf;
    let rxUB: Uint8Array | null = null;
    let shTxt = fit ? `fit=${fit.slope.toFixed(3)} cols=${fit.cols} (gate)` : 'fit=null';
    if (fit && fit.cols >= 40 && Math.abs(fit.slope) > 0.04) {
      const { xC } = fit;
      const slope = fit.slope;
      const shift = (x: number): number => fit.shift(x);
      const srcEnd = Math.min(h - 1, dy1 + 140);
      // Buffer sizing keeps the FULL-WIDTH linear extent (the sheared rows
      // below the digits are background, and deriveBand's run gate needs a
      // background-dominated window for its peak/p5 stats - a buffer sized
      // to the clamped shift range alone is ink end to end and every row
      // passes); the quadratic term may only grow it.
      let maxShift =
        Math.ceil(Math.abs(slope) * Math.max(xC, w - 1 - xC)) + 2;
      for (let x = 0; x < w; x += 1) {
        const s2 = Math.abs(shift(x));
        if (s2 > maxShift) maxShift = s2;
      }
      const bandH = Math.min(h, srcEnd - dy0 + 1 + maxShift);
      const sb = new Uint8Array(w * bandH);
      const rx = plane.rxU;
      const rxb = rx ? new Uint8Array(w * bandH) : null;
      for (let y = 0; y < bandH; y += 1) {
        const rb = y * w;
        for (let x = 0; x < w; x += 1) {
          let sy = dy0 + y + shift(x);
          if (sy < 0) sy = 0;
          else if (sy > h - 1) sy = h - 1;
          sb[rb + x] = g[sy * w + x];
          if (rxb) rxb[rb + x] = rx[sy * w + x];
        }
      }
      const medCacheSB = new Map<number, number>();
      medB = (yy: number): number => {
        let med = medCacheSB.get(yy);
        if (med === undefined) {
          const rowVals: number[] = [];
          for (let x = 0; x < w; x += 1) rowVals.push(sb[yy * w + x]);
          rowVals.sort((a, b) => a - b);
          med = rowVals[w >> 1];
          medCacheSB.set(yy, med);
        }
        return med;
      };
      const bandS = deriveBand(w, thr, 0, bandH - 1, sb, medB);
      shTxt = `SHEAR slope=${slope.toFixed(3)} c2=${fit.c2.toExponential(2)} xC=${xC.toFixed(0)} cols=${fit.cols} bandH=${bandH} -> s${bandS.dy0}..${bandS.dy1} rows=${bandS.rows}`;
      gB = sb;
      rxUB = rxb;
      ({ dy0, dy1, rows, p5, lowC, absFloor, inkMaxC, runs, merged, run } = bandS);
      rowCol = bandS.rowCol;
      // Band rescue: the re-derived band can outgrow the blob gate's cap
      // (frame 16 cand276: the true slope aligns the digits, but the run
      // gate merges digits + smear + shadow into one 468-row run and the
      // gate kills the whole candidate). Slide a gate-sized window across
      // the band and keep the position with the most glyph-like column
      // runs; density is the tiebreak.
      if (rows > 160) {
        let bestY0 = dy0;
        let bestGlyphs = -1;
        let bestDens = -1;
        for (let y0 = dy0; y0 + 160 <= dy1 + 1; y0 += 4) {
          const gl = countGlyphRuns(w, y0, y0 + 159, sb, medB, bandS.p5);
          const dens = gl.ink / (160 * w);
          if (gl.glyphs > bestGlyphs || (gl.glyphs === bestGlyphs && dens > bestDens)) {
            bestGlyphs = gl.glyphs;
            bestDens = dens;
            bestY0 = y0;
          }
        }
        if (bestGlyphs > 0 && bestY0 !== dy0) {
          dy0 = bestY0;
          dy1 = bestY0 + 159;
          rows = dy1 - dy0 + 1;
          tr(`  rescue s${dy0}..${dy1} rows=${rows} glyphs=${bestGlyphs}`);
        }
      }
    }
    tr(`cand barBot=${barBot} cap=${cap} p5=${p5} lowC=${lowC} absFloor=${absFloor} inkMaxC=${inkMaxC.toFixed(0)} runs=${runs.length} merged=${merged.length} run=${run ? `${run[0]}..${run[1]}` : 'none'} rows=${rows} sh=${shTxt}`);
    const blobs: HriBlob[] = [];
    if (rows >= 12 && rows <= 160) {
      // Column projection (contrast counts) -> blobs (gap >= 4 splits).
      // Ink level row-relative, same formula as mk()'s extent: defocused
      // strokes sit 10..25 below the row median, so a fixed med-15 clips
      // faint strokes to slivers on underexposed frames. The offset scales
      // with the med-to-p5 spread, clamped to [8, 15].
      const off15 = (med: number): number =>
        Math.min(15, Math.max(8, Math.round(0.35 * (med - p5))));
      const colDk = new Int32Array(w);
      for (let yy = dy0; yy <= dy1; yy += 1) {
        const med = medB(yy);
        const ink = med - off15(med);
        for (let x = 0; x < w; x += 1) if (gB[yy * w + x] < ink) colDk[x] += 1;
      }
      // Solid-background trim: the label sits narrower than the frame, so
      // band-edge columns can be the dark table/shelf beside it - near-solid
      // ink over the whole band (colDk >= 0.85x rows) in stretches of >= 20
      // columns. They are background, not glyphs: excluded from the
      // projection instead of being shredded by splitWide into slivers
      // (frame 15: 231- and 220-wide table blocks flanking the digits).
      const solidC = Math.max(6, Math.round(rows * 0.85));
      const bgCol = new Uint8Array(w);
      let bgN = 0;
      {
        let s0 = -1;
        for (let x = 0; x <= w; x += 1) {
          const solid = x < w && colDk[x] >= solidC;
          if (solid && s0 < 0) s0 = x;
          else if (!solid && s0 >= 0) {
            if (x - s0 >= 20) {
              for (let k = s0; k < x; k += 1) bgCol[k] = 1;
              bgN += 1;
            }
            s0 = -1;
          }
        }
      }
      tr(`  colDk rows=${rows} solidC=${solidC} bgStretches=${bgN}${bgN ? ` bg=${bgN > 1 ? 'edges' : 'x?'}` : ''}`);
      const raw: Array<{ x0: number; x1: number }> = [];
      let cb: { x0: number; x1: number } | null = null;
      let bgap = 0;
      for (let x = 0; x < w; x += 1) {
        if (colDk[x] >= 2 && !bgCol[x]) {
          if (!cb) cb = { x0: x, x1: x };
          else cb.x1 = x;
          bgap = 0;
        } else if (cb) {
          bgap += 1;
          if (bgap >= 4) {
            raw.push(cb);
            cb = null;
            bgap = 0;
          }
        }
      }
      if (cb) raw.push(cb);
      // Adaptive re-split of glare-bridged runs. The colDk >= 2 gate never
      // opens a gap where glare or defocus keeps a few ink columns, so digits
      // merge into one run (real frames: 412- and 402-wide runs over 7-9
      // glyphs). Re-split each run at its OWN valleys - v3, tuned on dumped
      // phone frames: a low stretch (below 38% of the run's peak ink) counts
      // as a glyph gap only when it is >= 20 columns wide (defocused bowl
      // interiors dip 3..15 columns, true gaps run 20..60); stretches a
      // brief lift apart (< 8 columns) are ONE gap (a smooth decay tail can
      // rise above the valley mid-gap); a gap that already passes the width
      // gate extends outward while ink stays under 55% of peak (the
      // fade-to-nothing edge of a defocused glyph); a gap touching the run
      // edge trims without a shoulder check (label/shelf edges); interior
      // gaps still need stroke ink (>= 0.4x peak within 24 columns) on BOTH
      // sides, so a bowl dip that survives the width gate cannot cut.
      const MIN_GAP = 20;
      const BRIDGE = 8;
      const resplit: Array<{ x0: number; x1: number }> = [];
      const shoulder = (r: { x0: number; x1: number }, a: number, b: number): number => {
        let m = 0;
        for (let x = Math.max(r.x0, a); x <= Math.min(r.x1, b); x += 1)
          if (colDk[x] > m) m = colDk[x];
        return m;
      };
      for (const r of raw) {
        let peak = 0;
        for (let x = r.x0; x <= r.x1; x += 1) if (colDk[x] > peak) peak = colDk[x];
        const valley = Math.max(2, Math.round(peak * 0.38));
        const extThr = peak * 0.55;
        const before = resplit.length;
        const lows: Array<[number, number]> = [];
        let g0 = -1;
        for (let x = r.x0; x <= r.x1 + 1; x += 1) {
          const low = x <= r.x1 && colDk[x] < valley;
          if (low) {
            if (g0 < 0) g0 = x;
          } else if (g0 >= 0) {
            lows.push([g0, x - 1]);
            g0 = -1;
          }
        }
        const gaps: Array<[number, number]> = [];
        for (const [a, b] of lows) {
          const last = gaps[gaps.length - 1];
          if (last && a - last[1] - 1 < BRIDGE) last[1] = b;
          else gaps.push([a, b]);
        }
        const cuts: Array<[number, number]> = [];
        const gapTxt: string[] = [];
        for (const [a, b] of gaps) {
          if (b - a + 1 < MIN_GAP) continue;
          let ge0 = a;
          let ge1 = b;
          while (ge0 - 1 >= r.x0 && colDk[ge0 - 1] < extThr) ge0 -= 1;
          while (ge1 + 1 <= r.x1 && colDk[ge1 + 1] < extThr) ge1 += 1;
          // A gap that swallowed the whole run trims nothing - the run is
          // noise structure (a spike glyph whose flanks all sit under extThr),
          // and the edge-trim rule below must not delete it. v2's shoulder
          // check blocked this by accident (clipped shoulders read empty);
          // require a kept flank on at least one side instead.
          if (ge0 <= r.x0 && ge1 >= r.x1) continue;
          gapTxt.push(`${ge0}..${ge1}`);
          const leftOk = ge0 <= r.x0 || shoulder(r, ge0 - 24, ge0 - 1) >= peak * 0.4;
          const rightOk = ge1 >= r.x1 || shoulder(r, ge1 + 1, ge1 + 24) >= peak * 0.4;
          if (leftOk && rightOk) cuts.push([ge0 - 1, ge1 + 1]);
        }
        let p0 = r.x0;
        for (const [cl, cr] of cuts) {
          if (cl >= p0) resplit.push({ x0: p0, x1: cl });
          p0 = Math.max(p0, cr);
        }
        if (p0 <= r.x1) resplit.push({ x0: p0, x1: r.x1 });
        tr(`  resplit ${r.x0}..${r.x1} peak=${peak} valley=${valley} gaps=[${gapTxt.join(',') || '-'}] cuts=${cuts.length} -> +${resplit.length - before}`);
      }
      raw.length = 0;
      for (const p of resplit) raw.push(p);
      // gh ceiling scales with the band: the 100px cap was tuned on
      // <=100-row bands, but a rescue band is 160 rows and frame 16's
      // digits are 161px tall (clipped to the band) - gh <= 100 killed
      // every digit (kept0=0 over 13 digit-like runs). rows <= 160 bounds
      // the ceiling; hMin/fill/rms/gw still guard streaks.
      const ghMax = Math.max(100, rows);
      // Blob extent at row-relative ink (off15, the same adaptive offset as
      // the projection): defocused strokes sit 10..25 below the row median,
      // so an absolute thr clips their vertical extent under hMin. soft =
      // leaf of a wide-blob split: the fill gate rejects solid blocks (bar
      // tails, shelf corners), but a split across a glyph stroke legitimately
      // yields dense partials, so split leaves skip it.
      const mk = (b: { x0: number; x1: number }, soft: boolean): HriBlob => {
        let y0 = dy1 + 1;
        let y1 = dy0;
        let x0 = b.x1 + 1;
        let x1 = b.x0;
        let dark = 0;
        for (let yy = dy0; yy <= dy1; yy += 1) {
          const med = medB(yy);
          const ink = med - off15(med);
          for (let x = b.x0; x <= b.x1; x += 1)
            if (gB[yy * w + x] < ink) {
              if (yy < y0) y0 = yy;
              if (yy > y1) y1 = yy;
              if (x < x0) x0 = x;
              if (x > x1) x1 = x;
              dark += 1;
            }
        }
        const gh = y1 - y0 + 1;
        const gw = x1 - x0 + 1;
        const fill = dark / Math.max(1, gw * gh);
        let vec: Float64Array | null = null;
        let rms = 0;
        let why = 'PASS';
        if (dark >= 30 && gh >= 8 && gh <= ghMax && gw >= 4 && gw <= 70 && (soft || fill <= 0.85)) {
          const src = rxUB ?? plane.rxU ?? gB;
          vec = new Float64Array(VEC_LEN);
          for (let yy = 0; yy < GRID_H; yy += 1)
            for (let x = 0; x < GRID_W; x += 1) {
              let acc = 0;
              let cnt = 0;
              const syA = y0 + Math.floor((yy * gh) / GRID_H);
              const syB = Math.min(y1 + 1, Math.max(syA + 1, y0 + Math.floor(((yy + 1) * gh) / GRID_H)));
              const sxA = x0 + Math.floor((x * gw) / GRID_W);
              const sxB = Math.min(x1 + 1, Math.max(sxA + 1, x0 + Math.floor(((x + 1) * gw) / GRID_W)));
              for (let sy = syA; sy < syB; sy += 1)
                for (let sx = sxA; sx < sxB; sx += 1) {
                  acc += 255 - src[sy * w + sx];
                  cnt += 1;
                }
              vec[yy * GRID_W + x] = acc / cnt / 255;
            }
          let mu = 0;
          for (let i = 0; i < vec.length; i += 1) mu += vec[i];
          mu /= vec.length;
          rms = 0;
          for (let i = 0; i < vec.length; i += 1) {
            vec[i] -= mu;
            rms += vec[i] * vec[i];
          }
          rms = Math.sqrt(rms / vec.length);
          // 0.08: a border/glare gradient strip is not glyph ink (digits sit
          // well above it).
          if (rms < 0.08) {
            vec = null;
            why = 'rms';
          } else for (let i = 0; i < vec.length; i += 1) vec[i] /= rms;
        } else {
          why =
            dark < 30 ? `dark=${dark}`
            : gh < 8 ? `gh=${gh}`
            : gh > ghMax ? `gh=${gh}`
            : gw < 4 ? `gw=${gw}`
            : gw > 70 ? `gw=${gw}`
            : `fill=${fill.toFixed(2)}`;
        }
        return { x0, x1, y0, y1, w: gw, h: gh, dark, fill, vec, rms, why };
      };
      // height filter: bar-bottom speckle is shorter than digit glyphs. 0.4
      // of the band rows: faint digits in a short band survive while
      // band-clipped partials do not.
      const hMin = rows * 0.4;
      const info = raw.map(mk);
      let kept = info.filter((m) => m.vec && m.h >= hMin);
      tr(`  raw=${raw.length} kept0=${kept.length} hMin=${hMin.toFixed(1)} widths=[${info.map((m) => m.w).sort((a, b) => a - b).join(',')}]`);
      // Wide-blob split: glare bridges defocused glyphs into runs. The split
      // runs over the RAW mk results, not `kept`: the mass fails the gw<=70
      // gate and would never reach a kept-list split. Split at the brightest
      // column (the valley between glyphs) and recurse until every piece is
      // under max(50, 1.6x median width) or depth 12.
      if (kept.length >= 12 || info.some((m) => m.w > 70)) {
        const ws = kept.map((m) => m.w).sort((a, b) => a - b);
        const wMed = ws.length ? ws[ws.length >> 1] : 30;
        const wLim = Math.max(50, wMed * 1.6);
        tr(`  split: wMed=${wMed} wLim=${wLim.toFixed(1)} wide=[${info.filter((m) => m.w >= wLim).map((m) => `${m.x0}..${m.x1}(w${m.w})`).join(',') || '-'}]`);
        const splitWide = (b: { x0: number; x1: number }, depth: number): HriBlob[] => {
          const m = mk(b, true);
          if (depth >= 12 || m.w < wLim) return [m];
          const ry0 = m.y0 <= m.y1 ? m.y0 : dy0;
          const ry1 = m.y0 <= m.y1 ? m.y1 : dy1;
          let bx = (b.x0 + b.x1) >> 1;
          let best = -1;
          for (let x = b.x0 + 5; x <= b.x1 - 5; x += 1) {
            let s = 0;
            for (let yy = ry0; yy <= ry1; yy += 1) s += gB[yy * w + x];
            s /= ry1 - ry0 + 1;
            if (s > best) {
              best = s;
              bx = x;
            }
          }
          tr(`    splitWide ${b.x0}..${b.x1} d=${depth} w=${m.w} @${bx}`);
          return [
            ...splitWide({ x0: b.x0, x1: bx }, depth + 1),
            ...splitWide({ x0: bx + 1, x1: b.x1 }, depth + 1),
          ];
        };
        const out: HriBlob[] = [];
        for (const m of info) {
          if (m.w >= wLim) out.push(...splitWide({ x0: m.x0, x1: m.x1 }, 0));
          else out.push(m);
        }
        kept = out.filter((m) => m.vec && m.h >= hMin);
        tr(`  kept1=${kept.length}`);
        // Right-edge trim: label-edge/shelf-corner junk always sits right of
        // the '>' guard, so pop from the right while the count exceeds
        // lead+12+'>' .
        let drops = 0;
        while (kept.length > 14 && drops < 5) {
          kept.pop();
          drops += 1;
        }
        tr(`  trim pops=${drops} -> kept=${kept.length}`);
      }
      for (const m of kept) blobs.push(m);
    }
    cands.push({
      barBot,
      band: { y0: dy0, y1: dy1, rows, blobs, note: rows < 12 || rows > 160 ? `h=${rows}` : '' },
    });
    tr(`cand barBot=${barBot}: band=${dy0}..${dy1} rows=${rows} blobs=${blobs.length}`);
  }
  return { cands, yBar, thr, h, colMax: conMax, rowCol, g: plane.g, w: plane.w };
}

/**
 * The climb: barBandY's span fallback can land inside the digit band (a real
 * phone frame's full-width digit rows out-score the bars), and the bars sit
 * ABOVE that y. Climb up from yBar while rows still carry barcode-class
 * contrast (>= 25% of the window peak); a quiet stretch over 60 rows ends the
 * climb; the total reach is capped at 400 rows. Returns the topmost structured
 * row - yBar itself when nothing structured sits above it.
 */
export function climbYOf(plane: Plane, yBar: number): number {
  const { w, h, g } = plane;
  const medOf = (yy: number): number => {
    const rowVals: number[] = [];
    for (let x = 0; x < w; x += 1) rowVals.push(g[yy * w + x]);
    rowVals.sort((a, b) => a - b);
    return rowVals[w >> 1];
  };
  const conOf = (yy: number): number => {
    const med = medOf(yy);
    let c = 0;
    for (let x = 0; x < w; x += 1) if (g[yy * w + x] < med - 25) c += 1;
    return c;
  };
  const winY1 = Math.min(h - 1, yBar + 560);
  let conMax = 0;
  for (let yy = yBar; yy <= winY1; yy += 1) conMax = Math.max(conMax, conOf(yy));
  const floor = conMax * 0.25;
  let top = yBar;
  let quiet = 0;
  for (let yy = yBar - 1; yy >= Math.max(0, yBar - 400); yy -= 1) {
    if (conOf(yy) >= floor) {
      top = yy;
      quiet = 0;
    } else if ((quiet += 1) > 60) break;
  }
  return top;
}

/**
 * The band pick: bar-band detect + blob pass, first candidate whose blobs
 * number 12..15 (13 = lead+12, 14 = lead+12+'>' guard). The probe's deep
 * re-crop branch was field-debugging geometry (window crops); the product
 * works on the full frame and needs no second pass - EXCEPT the climb retry:
 * when the span-fallback yBar lands inside the digit band no window below it
 * can hold the bars, so the pick climbs to the top of the structure and
 * redoes the whole scan from there (the block scan + med-rise split then find
 * the bar bottom even though yBar started below it). Frame 15 overshoots into
 * the shelf texture (top=y0=855) and still works: the retry's window covers
 * bars+digit glue. One retry only; frame 16 needs none (its yBar sits above
 * the bars, and the climb finds nothing structured to climb to).
 */
export function hriPickBlobs(plane: Plane): HriResult & { pick: HriCand | null } {
  const yBar = barBandY(plane).bestY;
  const findPick = (r: HriResult): HriCand | null =>
    r.cands.find((c) => c.band.blobs.length >= 12 && c.band.blobs.length <= 15) ?? null;
  let r = hriBlobs(plane, yBar);
  let pick = findPick(r);
  tr(`pick pass1 yBar=${yBar} counts=[${r.cands.map((c) => c.band.blobs.length).join(',')}] pick=${pick ? pick.barBot : '-'}`);
  if (!pick) {
    const cy = climbYOf(plane, yBar);
    tr(`pick climb cy=${cy}${cy >= 0 && cy < yBar - 24 ? ' -> retry' : ' no-retry'}`);
    if (cy >= 0 && cy < yBar - 24) {
      r = hriBlobs(plane, cy);
      pick = findPick(r);
      tr(`pick pass2 yBar=${cy} counts=[${r.cands.map((c) => c.band.blobs.length).join(',')}] pick=${pick ? pick.barBot : 'NONE'}`);
    }
  }
  return { ...r, pick };
}

/**
 * The band's blobs as lead + 12 slots: 13 blobs = lead+12; 14 = lead+12+
 * '>' guard (dropped); 12 = one merge - the slots cannot be told apart from
 * the lead, so it fails (the probe noted and carried on into an 11-slot
 * crash; the product refuses). Returns a fail string or the glyphs.
 */
export function hriSeq(band: HriBand): { fail?: string; lead?: HriBlob; seq?: HriBlob[]; note?: string } {
  const bs = band.blobs;
  let rest = bs;
  let note = '';
  if (bs.length === 14) {
    rest = bs.slice(0, 13);
    note = ' (+> dropped)';
  } else if (bs.length !== 13) {
    return { fail: `${bs.length} blobs: ${bs.map((m) => `${m.x0}..${m.x1}`).join(' ')}` };
  }
  if (rest.length < 13) return { fail: `${rest.length} slots (merge?): short` };
  return { lead: rest[0], seq: rest.slice(1), note };
}

// --------------------------------------------------------
// Classification (NCC against the pool) + slot-repair
// --------------------------------------------------------

/** Normalized cross-correlation of two unit-rms templates - a dot product. */
function ncc(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

/**
 * The pool sanitized for the engine: single-digit keys whose template is a
 * 560-number finite vector. A pool that is anything else (the harness's
 * empty `[]`, a corrupt file) simply holds no digits - the give-up path
 * degrades to the manual fallback, it never throws.
 */
function poolTemplates(pool: unknown): Record<string, PoolTemplate> {
  const out: Record<string, PoolTemplate> = {};
  if (!pool || typeof pool !== 'object') return out;
  for (const [d, t] of Object.entries(pool as Record<string, unknown>)) {
    if (!/^[0-9]$/.test(d)) continue;
    const vec = (t as PoolTemplate | null | undefined)?.vec;
    if (!Array.isArray(vec) || vec.length !== VEC_LEN) continue;
    if (!vec.every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
    out[d] = { vec, fill: Number((t as PoolTemplate).fill) || 0 };
  }
  return out;
}

/** The band's 13 glyphs classified against the pool: digit per glyph. */
function classifyGlyphs(blobs: HriBlob[], tpl: Record<string, PoolTemplate>): { digit: string; v: number }[] | null {
  const digits = Object.keys(tpl);
  const out: { digit: string; v: number }[] = [];
  for (const m of blobs) {
    if (!m.vec) return null;
    let bestDigit = '';
    let bestV = -Infinity;
    for (const d of digits) {
      const v = ncc(m.vec, tpl[d].vec);
      if (v > bestV) {
        bestV = v;
        bestDigit = d;
      }
    }
    out.push({ digit: bestDigit, v: bestV });
  }
  return out;
}

/**
 * The EAN-13 check-digit slot-repair. The 12 HRI slots are the code's
 * digits 2..13 and digit 13 IS the check digit - the classification of 13
 * glyphs is right when checkDigit(digits 1..12) == digit 13, and the
 * check digit is the free constraint that catches a misread glyph. The
 * classified reading is tried first; when it fails the checksum, every
 * assignment of up to 3 positions (any of the 13) to any pool digit is
 * enumerated and the checksum-valid candidates compete by summed NCC - the
 * best-filling, least-repaired reading wins. No valid candidate: null (the
 * fallback's cue). Bounded: 13 + 78 + 286 subsets x at most 10^3 candidates.
 */
function repairCode(blobs: HriBlob[], scored: { digit: string; v: number }[], tpl: Record<string, PoolTemplate>): string | null {
  const digits = Object.keys(tpl);
  const base = scored.map((x) => x.digit);
  const digitIdx = new Map(digits.map((d, i) => [d, i]));
  // Per position per digit the NCC once - the repair's score is then sums.
  const nccTab = blobs.map((m) => digits.map((d) => ncc(m.vec as Float64Array, tpl[d].vec)));
  const ok = (arr: string[]): boolean =>
    checkDigit(arr.slice(0, 12).map(Number)) === Number(arr[12]);
  const scoreOf = (arr: string[]): number => {
    let s = 0;
    for (let i = 0; i < 13; i += 1) s += nccTab[i][digitIdx.get(arr[i]) as number];
    return s;
  };
  if (ok(base)) return base.join('');
  let bestCode: string | null = null;
  let bestScore = -Infinity;
  const consider = (arr: string[]): void => {
    if (!ok(arr)) return;
    const sc = scoreOf(arr);
    if (sc > bestScore) {
      bestScore = sc;
      bestCode = arr.join('');
    }
  };
  for (let a = 0; a < 13; a += 1)
    for (const d of digits) {
      const arr = base.slice();
      arr[a] = d;
      consider(arr);
    }
  for (let a = 0; a < 13; a += 1)
    for (let b = a + 1; b < 13; b += 1)
      for (const d1 of digits)
        for (const d2 of digits) {
          const arr = base.slice();
          arr[a] = d1;
          arr[b] = d2;
          consider(arr);
        }
  for (let a = 0; a < 13; a += 1)
    for (let b = a + 1; b < 13; b += 1)
      for (let c = b + 1; c < 13; c += 1)
        for (const d1 of digits)
          for (const d2 of digits)
            for (const d3 of digits) {
              const arr = base.slice();
              arr[a] = d1;
              arr[b] = d2;
              arr[c] = d3;
              consider(arr);
            }
  return bestCode;
}

// --------------------------------------------------------
// The entry points
// --------------------------------------------------------

/**
 * Harvest on a confirmed code: the frame's HRI glyphs, labeled by the code
 * zxing just proved (the code IS the label - digits 2..13 are the 12 slots,
 * digit 1 the lead glyph). Eligibility is the probe's: real glyph - enough
 * ink, real fill, glyph-height, a digit-width floor, no bleed box - best
 * fill per digit wins. The width floor is the sliver guard: bar tails and
 * shadow streaks run 4..6 px wide (one module) in the dumped frames while
 * the narrowest real digit - a '1' - is 12 px at the reference scale, so
 * anything under 12 px is structure, not a glyph. A 13-digit EAN-13 or an
 * empty pool; a frame without a readable digit band harvests nothing (a
 * missed seed, never a scan failure).
 */
export function harvestTemplates(image: FrameImage, code: string): ScanPool {
  if (!/^\d{13}$/.test(code)) {
    tr(`harvest(${code}): bad code`);
    return {};
  }
  try {
    const plane = planeOf(image);
    const r = hriPickBlobs(plane);
    if (!r.pick) {
      tr(`harvest(${code}): no pick`);
      return {};
    }
    const s = hriSeq(r.pick.band);
    if (!s.seq || !s.lead) {
      tr(`harvest(${code}): seq fail (${s.fail || 'short'})`);
      return {};
    }
    const out: ScanPool = {};
    const keep = (digit: string, m: HriBlob | undefined): void => {
      if (!m?.vec) return;
      if (m.dark < 60 || m.fill < 0.1 || m.h < 25 || m.w < 12 || m.w > 45) return;
      const cur = out[digit];
      if (!cur || m.fill > cur.fill) out[digit] = { vec: Array.from(m.vec), fill: m.fill };
    };
    keep(code[0], s.lead);
    for (let j = 0; j < 12; j += 1) keep(code[1 + j], s.seq[j]);
    tr(`harvest(${code}): ${Object.keys(out).length} templates [${Object.keys(out).sort().join(',')}]`);
    return out;
  } catch (e) {
    tr(`harvest(${code}): THREW ${e}`);
    return {};
  }
}

/**
 * Read the give-up frame: the HRI pass over the last frame the decoder saw,
 * the 13 glyphs classified against the pool the phones seeded, the check
 * digit repaired over the low-confidence readings. The 13-digit code or
 * null - null (no pool, no band, no valid checksum) is the manual fallback's
 * cue, and a frame that breaks the engine anywhere degrades to null too.
 */
export function readCodeFromFrame(image: FrameImage, pool: unknown): string | null {
  const tpl = poolTemplates(pool);
  const digits = Object.keys(tpl);
  if (!digits.length) return null;
  try {
    const plane = planeOf(image);
    const r = hriPickBlobs(plane);
    if (!r.pick) return null;
    const s = hriSeq(r.pick.band);
    if (!s.seq || !s.lead) return null;
    const blobs = [s.lead, ...s.seq];
    const scored = classifyGlyphs(blobs, tpl);
    if (!scored) return null;
    return repairCode(blobs, scored, tpl);
  } catch {
    return null;
  }
}