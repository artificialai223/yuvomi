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
function bandProfile(plane: Plane, yc: number): { sm: Float64Array; thr: number; runs: Array<{ x0: number; x1: number }> } {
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
function barBandY(plane: Plane, yLoFrac = 0.08, yHiFrac = 0.75): { bestY: number; bestN: number } {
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

/**
 * Digit-band candidates below the bar band, each split into glyph blobs.
 * Bar bottom from column counts (density valleys fail on the real frames),
 * digit band from row-relative contrast ink counts, blobs from a column
 * projection with gap >= 4 splits, wide glare bridges peeled by recursive
 * brightest-column splits, right-edge junk trimmed past lead+12+'>' .
 */
function hriBlobs(plane: Plane, yBar: number): HriResult {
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
  // bar-bottom scan: bars are near-full-width ink columns; the digit row
  // carries ~13 narrow strokes. barBot = last row whose dark-column count is
  // still >= 40% of the window max.
  const winY1 = Math.min(h - 1, yBar + 340);
  const rowCol: number[] = [];
  let colMax = 0;
  for (let yy = yBar; yy <= winY1; yy += 1) {
    let c = 0;
    for (let x = 0; x < w; x += 1) if (g[yy * w + x] < thr) c += 1;
    rowCol.push(c);
    if (c > colMax) colMax = c;
  }
  // barBot candidates: ends of high blocks (>= 40% of colMax) followed by a
  // >=3-row low tail. A glare dip can split the bar block in two and its
  // flush bar/digit boundary is a 3-row gap - every block end becomes a
  // candidate and the 12..15-blob gate picks the right one. Fallback
  // (crop-clipped, no tail): the last high row.
  const hiThr = Math.max(12, colMax * 0.4);
  const barCands: number[] = [];
  let blk0 = -1;
  for (let i = 20; i < rowCol.length; i += 1) {
    if (rowCol[i] >= hiThr) {
      if (blk0 < 0) blk0 = i;
      continue;
    }
    if (blk0 >= 0) {
      if (i + 3 <= rowCol.length) {
        let tail = true;
        for (let k = i; k < i + 3; k += 1)
          if (rowCol[k] >= hiThr) {
            tail = false;
            break;
          }
        if (tail) barCands.push(yBar + i - 1);
      }
      blk0 = -1;
    }
  }
  if (!barCands.length)
    for (let i = rowCol.length - 1; i >= 20; i -= 1)
      if (rowCol[i] >= hiThr) {
        barCands.push(yBar + i);
        break;
      }
  const cands: HriCand[] = [];
  for (const barBot of barCands) {
    // digit band: barBot+1 down, backstop cap barBot+160. Contrast-based ink
    // counts (pixels < rowMedian - 25): absolute thr breaks in the deep
    // window where the shelf gradient dominates colMax; median-relative
    // counts label strokes on the bright label and ignore uniform dark. Runs
    // of ink rows merged across <= 8 light rows (a faint digit can dip under
    // the threshold mid-glyph), first run >= 20 rows.
    const cap = Math.min(winY1, barBot + 160);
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
    let peakC = 0;
    for (let yy = barBot + 1; yy <= cap; yy += 1) {
      const med = medOf(yy);
      let c = 0;
      for (let x = 0; x < w; x += 1) if (g[yy * w + x] < med - 25) c += 1;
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
    let rs = -1;
    for (let yy = barBot + 1; yy <= cap; yy += 1) {
      const med = medOf(yy);
      let c = 0;
      for (let x = 0; x < w; x += 1) if (g[yy * w + x] < med - 25) c += 1;
      if (c >= lowC && c < inkMaxC && rowCol[yy - yBar] >= absFloor) {
        if (rs < 0) rs = yy;
      } else if (rs >= 0) {
        runs.push([rs, yy - 1]);
        rs = -1;
      }
    }
    if (rs >= 0) runs.push([rs, cap]);
    const merged: Array<[number, number]> = [];
    for (const r of runs) {
      const last = merged[merged.length - 1];
      if (last && r[0] - last[1] - 1 <= 8) last[1] = r[1];
      else merged.push([r[0], r[1]]);
    }
    const run = merged.find((r) => r[1] - r[0] + 1 >= 20) ?? null;
    const dy0 = run ? run[0] : barBot + 1;
    const dy1 = run ? run[1] : barBot;
    const rows = dy1 - dy0 + 1;
    const blobs: HriBlob[] = [];
    if (rows >= 12 && rows <= 160) {
      // column projection (contrast counts) -> blobs (gap >= 4 splits).
      // Ink level med-15, same as mk()'s extent: defocused strokes sit
      // 10..25 below the row median, so med-25 projection would see slivers.
      const colDk = new Int32Array(w);
      for (let yy = dy0; yy <= dy1; yy += 1) {
        const med = medOf(yy);
        for (let x = 0; x < w; x += 1) if (g[yy * w + x] < med - 15) colDk[x] += 1;
      }
      const raw: Array<{ x0: number; x1: number }> = [];
      let cb: { x0: number; x1: number } | null = null;
      let bgap = 0;
      for (let x = 0; x < w; x += 1) {
        if (colDk[x] >= 2) {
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
      // Blob extent at row-relative ink (med-15), not the absolute otsu thr:
      // defocused strokes sit 10..25 below the row median, so an absolute
      // thr clips their vertical extent under hMin. soft = leaf of a
      // wide-blob split: the fill gate rejects solid blocks (bar tails, shelf
      // corners), but a split across a glyph stroke legitimately yields dense
      // partials, so split leaves skip it.
      const mk = (b: { x0: number; x1: number }, soft: boolean): HriBlob => {
        let y0 = dy1 + 1;
        let y1 = dy0;
        let x0 = b.x1 + 1;
        let x1 = b.x0;
        let dark = 0;
        for (let yy = dy0; yy <= dy1; yy += 1) {
          const ink = medOf(yy) - 15;
          for (let x = b.x0; x <= b.x1; x += 1)
            if (g[yy * w + x] < ink) {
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
        if (dark >= 30 && gh >= 8 && gh <= 100 && gw >= 4 && gw <= 70 && (soft || fill <= 0.85)) {
          const src = plane.rxU ?? g;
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
            : gh > 100 ? `gh=${gh}`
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
      // Wide-blob split: glare bridges defocused glyphs into runs. The split
      // runs over the RAW mk results, not `kept`: the mass fails the gw<=70
      // gate and would never reach a kept-list split. Split at the brightest
      // column (the valley between glyphs) and recurse until every piece is
      // under max(50, 1.6x median width) or depth 12.
      if (kept.length >= 12 || info.some((m) => m.w > 70)) {
        const ws = kept.map((m) => m.w).sort((a, b) => a - b);
        const wMed = ws.length ? ws[ws.length >> 1] : 30;
        const wLim = Math.max(50, wMed * 1.6);
        const splitWide = (b: { x0: number; x1: number }, depth: number): HriBlob[] => {
          const m = mk(b, true);
          if (depth >= 12 || m.w < wLim) return [m];
          const ry0 = m.y0 <= m.y1 ? m.y0 : dy0;
          const ry1 = m.y0 <= m.y1 ? m.y1 : dy1;
          let bx = (b.x0 + b.x1) >> 1;
          let best = -1;
          for (let x = b.x0 + 5; x <= b.x1 - 5; x += 1) {
            let s = 0;
            for (let yy = ry0; yy <= ry1; yy += 1) s += g[yy * w + x];
            s /= ry1 - ry0 + 1;
            if (s > best) {
              best = s;
              bx = x;
            }
          }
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
        // Right-edge trim: label-edge/shelf-corner junk always sits right of
        // the '>' guard, so pop from the right while the count exceeds
        // lead+12+'>' .
        let drops = 0;
        while (kept.length > 14 && drops < 5) {
          kept.pop();
          drops += 1;
        }
      }
      for (const m of kept) blobs.push(m);
    }
    cands.push({
      barBot,
      band: { y0: dy0, y1: dy1, rows, blobs, note: rows < 12 || rows > 160 ? `h=${rows}` : '' },
    });
  }
  return { cands, yBar, thr, h, colMax, rowCol, g: plane.g, w: plane.w };
}

/**
 * The band pick: bar-band detect + blob pass, first candidate whose blobs
 * number 12..15 (13 = lead+12, 14 = lead+12+'>' guard). The probe's deep
 * re-crop branch was field-debugging geometry (window crops); the product
 * works on the full frame and needs no second pass.
 */
function hriPickBlobs(plane: Plane): HriResult & { pick: HriCand | null } {
  const yBar = barBandY(plane).bestY;
  const r = hriBlobs(plane, yBar);
  const pick = r.cands.find((c) => c.band.blobs.length >= 12 && c.band.blobs.length <= 15) ?? null;
  return { ...r, pick };
}

/**
 * The band's blobs as lead + 12 slots: 13 blobs = lead+12; 14 = lead+12+
 * '>' guard (dropped); 12 = one merge - the slots cannot be told apart from
 * the lead, so it fails (the probe noted and carried on into an 11-slot
 * crash; the product refuses). Returns a fail string or the glyphs.
 */
function hriSeq(band: HriBand): { fail?: string; lead?: HriBlob; seq?: HriBlob[]; note?: string } {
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
 * ink, real fill, glyph-height, no bleed box - best fill per digit wins.
 * A 13-digit EAN-13 or an empty pool; a frame without a readable digit band
 * harvests nothing (a missed seed, never a scan failure).
 */
export function harvestTemplates(image: FrameImage, code: string): ScanPool {
  if (!/^\d{13}$/.test(code)) return {};
  try {
    const plane = planeOf(image);
    const r = hriPickBlobs(plane);
    if (!r.pick) return {};
    const s = hriSeq(r.pick.band);
    if (!s.seq || !s.lead) return {};
    const out: ScanPool = {};
    const keep = (digit: string, m: HriBlob | undefined): void => {
      if (!m?.vec) return;
      if (m.dark < 60 || m.fill < 0.1 || m.h < 25 || m.w > 45) return;
      const cur = out[digit];
      if (!cur || m.fill > cur.fill) out[digit] = { vec: Array.from(m.vec), fill: m.fill };
    };
    keep(code[0], s.lead);
    for (let j = 0; j < 12; j += 1) keep(code[1 + j], s.seq[j]);
    return out;
  } catch {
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