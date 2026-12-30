/**
 * Module: Pantry - add from barcode
 * Purpose: the toolbar's "Add from Barcode" path: the camera scan dialog, the
 *          Open Food Facts lookup, the prefill built from the name template
 *          and the item created in the pantry. The dialog is staged - scan,
 *          lookup, confirm form - in ONE openModal, three stages.
 * Dependencies: /api.js, /i18n.js, zxing-wasm/reader (dynamic import, own
 *        chunk - the decoder; the 936KB wasm itself is fetched by address
 *        from /vendor/zxing/, not bundled and not from a CDN)
 *
 * Part of the pantry page; the entry and the order of the layers: pantry/index.ts.
 *
 * DECODER: one engine on every platform - zxing-cpp, compiled to WebAssembly.
 * Every 125ms the current video frame is drawn to a canvas and handed to the
 * C++ engine as ImageData: its line scanners cross the whole frame at many
 * angles, so a tilted, hand-held label decodes without the 90-degree retries
 * the JS engine needed, and a miss costs single-digit milliseconds instead
 * of the JS engine's 50-100 - the field evidence for the swap: 1080p@30fps
 * with readable bars in the mirror, one 6-digit misread in 46s. EAN/UPC
 * only - what a pantry item wears. A frame without a finding is no error; a camera that never delivers pixels (~3s) or a decoder that
 * cannot start reports via onDecoderDown - the dialog then shows the
 * manual entry. A code fires only after it appeared in three frames: a
 * single frame's reading is a guess (glare, a reflection, a half-seen
 * stripe), the same code across frames is a barcode. The frame is the
 * whole picture - the code may sit anywhere in it, move between frames
 * and come and go with the light: sightings are matched by code alone,
 * never by position, and a code that stops appearing is forgotten after
 * 6s, so a hand that cannot hold still still confirms. A 5s duplicate
 * guard keeps the same code from firing again right after being put down.
 *
 * FOCUS: the wall iPad's base camera could not find the focus at 30cm and
 * decoded the soft bars to nothing - and the constraints only stick once
 * the stream runs (html5-qrcode's issue #820 and the iOS threads behind it
 * agree). Once the first real frame has arrived, the track is asked in ONE
 * call for whatever it supports: continuous autofocus, a zoom within 2x,
 * the focus distance, the frame rate, the native resolution - all
 * best-effort, a camera without the extended constraints keeps its
 * defaults. A first sighting additionally points the focus at the centre
 * of the frame.
 *
 * DIAGNOSTICS: the button on the camera box opens the field panel - the
 * frame as the decoder sees it, the track's settings and the tick
 * counters. A kiosk cannot open a console; the panel is the console - and
 * the session log is its other half: the modal buffers what happens and
 * posts the buffer to POST /pantry/scan-diagnostics when the session ends
 * (the decoder goes down, a code confirms, the dialog closes), so a field
 * failure travels to the server's disk instead of staying on the device.
 *
 * CAMERA: opens with the facing stored for the account
 * (`pantry_scan_facing:user:<id>`, default `environment` = the back camera).
 * The flip button on the box restarts the stream with the other facing and
 * sends it per PUT /pantry/scan-settings - every member may write the facing
 * (the wall tablet scans with a member account, the flip must survive the
 * next open, on its own key), the template only an admin.
 *
 * NAME TEMPLATE: comes from GET /pantry/scan-settings (the module settings
 * under Settings > Modules) and fills ONLY the name field - editing stays.
 * Empty template parts drop their separator: "{brand} - {item}" without a
 * brand becomes "{item}", not " - {item}".
 */

import { html } from 'lit-html';
import type { ReaderOptions } from 'zxing-wasm/reader';
import { api } from '/api.js';
import { t, getLocale } from '/i18n.js';
import { REQUIRED_MARK } from '/utils/html.ts';
import { draw, foreign, type Markup } from '/utils/lit-draw.ts';
import { openModal, reportFieldError, type DialogHandle } from '/components/modal.js';
import { errorSentence } from '/utils/friendly-error.ts';
import { showToast } from '/utils/toast-show.ts';
import { DEFAULT_CATEGORY_NAME } from '/utils/shopping-categories.ts';
import { locationLabel } from '/utils/pantry-locations.ts';
import { PANTRY_UNITS, normalizePantryQuantity } from '/shared/pantry-units.ts';
import { reloadAfterSave } from '/utils/reload-after-save.ts';
import { pantryHooks, state } from './state.ts';
import { unitLabel } from './format.ts';
import { readOnly } from './common.ts';
import { loadPantry } from './data.ts';
import { renderFilters } from './views/filters.ts';
import type { PantryItemPayload } from './types.ts';
import {
  harvestTemplates,
  readCodeFromFrame,
  setHriTrace,
  hriTraceDump,
} from './hri-ocr.ts';

// --------------------------------------------------------
// Open Food Facts
// --------------------------------------------------------

// The product answer's field list lives server-side in
// server/routes/pantry-scan-lookup.js - the proxy builds the URL. What stays
// here is the interface following the answer parts the pantry reads.
const OFF_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const OFF_TIMEOUT_MS = 8000;
const DUPLICATE_GUARD_MS = 5000;

interface OffProduct {
  code?: string;
  product_name?: string;
  generic_name?: string;
  brands?: string;
  quantity?: string;
  best_before_date?: string;
  categories_tags?: string[];
  image_front_small_url?: string;
}

/**
 * The product behind a code: first the 30-day cache in localStorage, then the
 * server proxy `/api/v1/pantry/scan-lookup` - world.openfoodfacts.org sits
 * behind the CSP `connect-src 'self'`, a direct fetch from the page would
 * crash into it (`lc` for the localized name). A `status: 0` or an error is
 * NOT a miss: null means "fill in by hand".
 */
async function lookupProduct(code: string): Promise<OffProduct | null> {
  const cacheKey = `yuvomi.off.${code}`;
  try {
    const cached = JSON.parse(localStorage.getItem(cacheKey) || 'null');
    if (cached && typeof cached.ts === 'number' && Date.now() - cached.ts < OFF_CACHE_TTL_MS && cached.product) {
      return cached.product as OffProduct;
    }
  } catch { /* a broken cache entry is the next call's problem */ }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OFF_TIMEOUT_MS);
  try {
    const lang = getLocale();
    const url = `/api/v1/pantry/scan-lookup/${encodeURIComponent(code)}?lc=${encodeURIComponent(lang)}`;
    const response = await fetch(url, { signal: controller.signal });
    const data = await response.json() as { status?: number; product?: OffProduct };
    const product = data?.status === 1 && data.product ? data.product : null;
    if (product) {
      try { localStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), product })); } catch { /* full */ }
    }
    return product;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// --------------------------------------------------------
// Name template
// --------------------------------------------------------

const TEMPLATE_VARS = ['brand', 'item', 'quantity', 'category'] as const;
const DEFAULT_TEMPLATE = '{brand} - {item}';
const TEMPLATE_RE = /\{(brand|item|quantity|category)\}/g;
/** A literal made only of separators - may drop when a part comes out empty. */
const SEPARATOR_RE = /^[\s]*[-–—:,/|·+]+[\s]*$/;

interface TemplateVars { brand: string; item: string; quantity: string; category: string }

/**
 * Substitutes the variables. A variable that comes out empty drops out, and
 * so does the separator next to it (" - " between two variables), and what
 * remains is freed of stray spaces - "{brand} - {item}" without a brand
 * reads "Pasta", not " - Pasta".
 */
export function applyTemplate(template: string, vars: TemplateVars): string {
  const tokens: Array<{ kind: 'var' | 'text'; text: string }> = [];
  let last = 0;
  let match: RegExpExecArray | null;
  TEMPLATE_RE.lastIndex = 0;
  while ((match = TEMPLATE_RE.exec(template)) !== null) {
    if (match.index > last) tokens.push({ kind: 'text', text: template.slice(last, match.index) });
    tokens.push({ kind: 'var', text: match[1] });
    last = match.index + match[0].length;
  }
  if (last < template.length) tokens.push({ kind: 'text', text: template.slice(last) });

  const parts: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const value = token.kind === 'var' ? String(vars[token.text as keyof TemplateVars] ?? '').trim() : token.text;
    if (token.kind === 'var' && !value) continue;
    if (token.kind === 'text') {
      const prevVarDropped = i > 0 && tokens[i - 1].kind === 'var' && !String(vars[tokens[i - 1].text as keyof TemplateVars] ?? '').trim();
      const nextVarDropped = i < tokens.length - 1 && tokens[i + 1].kind === 'var' && !String(vars[tokens[i + 1].text as keyof TemplateVars] ?? '').trim();
      if ((prevVarDropped || nextVarDropped) && SEPARATOR_RE.test(value)) continue;
    }
    parts.push(value);
  }
  return parts.join('').replace(/\s{2,}/g, ' ').trim();
}

// --------------------------------------------------------
// Camera facing
// --------------------------------------------------------

/** The device's back (`environment`) or front (`user`) camera. */
export type ScanFacing = 'environment' | 'user';

interface ScanSettings { template: string; facing: ScanFacing }

/**
 * Template AND facing from one GET. An error leaves the defaults in place -
 * a camera without a stored choice is the rule, not the failure.
 */
async function loadScanSettings(): Promise<ScanSettings> {
  try {
    const res = await api.get('/pantry/scan-settings');
    const template = String(res.data?.template || '').trim();
    const facing = res.data?.facing === 'user' ? 'user' : 'environment';
    return { template: template || DEFAULT_TEMPLATE, facing };
  } catch {
    return { template: DEFAULT_TEMPLATE, facing: 'environment' };
  }
}

// --------------------------------------------------------
// Product -> form values
// --------------------------------------------------------

/**
 * The product's quantity ("500 g", "1.5 L") as quantity + pantry unit. When
 * the unit text does not match a pantry unit it stays at the default
 * (1 / piece) - the value is up for choice in the template or the form.
 */
function parseOffQuantity(text: string | undefined): { quantity: number; unit: string } | null {
  if (!text) return null;
  const match = String(text).trim().match(/^(\d+(?:[.,]\d+)?)\s*(kg|g|ml|l)\b/i);
  if (!match) return null;
  const unit = match[2].toLowerCase();
  if (!PANTRY_UNITS.includes(unit)) return null;
  const quantity = normalizePantryQuantity(match[1].replace(',', '.'), { fallback: 1 });
  if (!Number.isFinite(quantity) || quantity <= 0) return null;
  return { quantity, unit };
}

/**
 * The product's category: the last segments of its OFF tags against the
 * household's categories. When nothing matches, the default category holds.
 */
function matchCategory(tags: string[] | undefined): string {
  const known = new Map(state.categories.map((cat) => [cat.name.toLowerCase(), cat.name]));
  for (const tag of tags || []) {
    const segment = String(tag).split(':').pop()?.toLowerCase();
    if (segment && known.has(segment)) return known.get(segment)!;
  }
  return state.categories.find((cat) => cat.name === DEFAULT_CATEGORY_NAME)?.name ?? state.categories[0]?.name ?? DEFAULT_CATEGORY_NAME;
}

function validDateKey(value: string | undefined): string | null {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

// --------------------------------------------------------
// Sound
// --------------------------------------------------------

/**
 * The beep on a hit. A WebAudio oscillator instead of navigator.vibrate:
 * iOS Safari does not know it, and the context may only run after a gesture
 * - created when the dialog opens (a button tap). When the gesture loses
 * its way to the context - the module's dynamic import or a kiosk WebView
 * can cost it - the context starts suspended: beep() then calls resume()
 * and fires the tone as soon as the context runs. The dialog's buttons
 * (flip, manual entry) prime it once more on every tap, so a context
 * interrupted later is on its way again before the next hit arrives.
 */
let audioContext: AudioContext | null = null;

function primeAudio(): void {
  try {
    audioContext ??= new AudioContext();
    if (audioContext.state === 'suspended') void audioContext.resume();
  } catch { /* kein Ton, kein Weltuntergang */ }
}

function playTone(ctx: AudioContext): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.value = 1175;
  gain.gain.setValueAtTime(0.0001, ctx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.16);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start();
  osc.stop(ctx.currentTime + 0.18);
}

function beep(): void {
  try {
    if (!audioContext) primeAudio(); // context missing entirely: create one (gesture required)
    const ctx = audioContext;
    if (!ctx) return;
    if (ctx.state === 'running') {
      playTone(ctx);
      return;
    }
    // Suspended (kiosk, lost gesture): resume and the tone as soon as the
    // context runs. The very first tone may arrive a beat later - the next
    // one for sure, and resume is pending until then.
    void ctx.resume().then(() => { if (ctx.state === 'running') playTone(ctx); }).catch(() => undefined);
  } catch { /* still */ }
}

// --------------------------------------------------------
// Session diagnostics
// --------------------------------------------------------

/** The flush causes the server's schema names (PantryScanDiagnosticsInput). */
type ScanDiagReason = 'camera-error' | 'decoder-down' | 'confirm' | 'close';

/** Events past this are dropped - a session is tens of them, the cap is the
 *  guard against a loop nobody saw. */
const DIAG_MAX_EVENTS = 400;

/** Throw samples: at most this many per distinct message, and at most this
 *  many distinct messages remembered. The repeated failure is the signal;
 *  the fiftieth copy of it is noise. */
const DIAG_THROW_SAMPLES = 2;
const DIAG_THROW_MESSAGES = 8;

/** HRI trace lines per event: a full engine run is tens of lines (election,
 *  shear, rescue, blobs); the cap keeps a pathological candidate storm from
 *  bloating the flush. */
const DIAG_HRI_TRACE_LINES = 120;

interface ScanDiagEvent {
  t: number;
  e: string;
  [key: string]: unknown;
}

interface ScanDiagLog {
  note: (event: string, data?: Record<string, unknown>) => void;
  noteThrow: (err: unknown, ms: number) => void;
  flush: (reason: ScanDiagReason) => void;
}

/**
 * The session log the kiosk cannot read: a kiosk cannot open a console, so
 * the modal buffers what happens - camera, decoder, frames, errors - and
 * posts the buffer to /pantry/scan-diagnostics when the session ends (the
 * decoder goes down, a code confirms, the dialog closes). The server appends
 * one JSON line per flush; the retrieval is a docker exec away. Always on,
 * low volume: a flush with nothing buffered is never sent, the throw samples
 * are deduped by message, and the POST is fire-and-forget - the scan never
 * waits on the log, and a failing log never touches the scan.
 */
function createScanDiagLog(): ScanDiagLog {
  const startedAt = Date.now();
  const sessionId = `${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const events: ScanDiagEvent[] = [];
  const throws = new Map<string, number>();
  const note = (event: string, data?: Record<string, unknown>): void => {
    if (events.length >= DIAG_MAX_EVENTS) return;
    events.push({ t: Date.now() - startedAt, e: event, ...(data ?? {}) });
  };
  const noteThrow = (err: unknown, ms: number): void => {
    const message = String((err as Error | undefined)?.message ?? err).slice(0, 300) || 'unknown';
    const seen = throws.get(message) ?? 0;
    if (seen >= DIAG_THROW_SAMPLES) return;
    if (seen === 0 && !throws.has(message) && throws.size >= DIAG_THROW_MESSAGES) return;
    throws.set(message, seen + 1);
    note('decode-throw', { ms, message, again: seen + 1 });
  };
  const flush = (reason: ScanDiagReason): void => {
    if (!events.length) return;
    const batch = events.splice(0, events.length);
    void api.post('/pantry/scan-diagnostics', { reason, session: sessionId, events: batch }).catch(() => undefined);
  };
  return { note, noteThrow, flush };
}

// --------------------------------------------------------
// Camera
// --------------------------------------------------------

/** The scan cadence: one frame every 125ms. The timer queues the next tick
 *  ahead of the decode, and a tick whose frame is still decoding is skipped -
 *  the wasm engine finishes in single-digit milliseconds, so the skip is a
 *  guard, not the rule. The wall iPad streams at 30fps and the object is
 *  hand-held: at 250ms the tick sampled roughly every eighth frame and a
 *  wobble could hide the bars from all of them - 125ms doubles the attempts,
 *  and the decode-ms counter in the field panel says what a tick costs. */
const SCAN_TICK_MS = 125;

/** Frames in a row without readable pixels (~3s at the 125ms tick) before
 *  the decoder is declared down - a camera that never delivers must not
 *  scan in silence. */
const FRAME_GIVE_UP = 24;

/** Frames the same code must appear in before it fires (~0.4s of holding
 *  the barcode): one frame's reading is a guess - glare, a reflection, a
 *  half-seen stripe - the same code across frames is a barcode. */
const CONFIRM_HITS = 3;

/** A code that stops appearing is forgotten after this long, so one stale
 *  sighting cannot ride along into the next scan. Six seconds, not two:
 *  the object is hand-held and cannot sit still - it wobbles out of the
 *  frame between sightings, and the window must outlast the wobble. */
const CANDIDATE_EXPIRY_MS = 6000;

/** The constraints for one facing - only the facingMode changes. The
 *  resolution is the highest ideal the base iPad's camera can serve:
 *  the wall report decoded nothing at 720p while the phone managed -
 *  soft, close-range bars need every pixel there is (#820's recipe). */
function cameraConstraints(facing: ScanFacing): MediaTrackConstraints {
  return {
    facingMode: { ideal: facing },
    width: { ideal: 1920 },
    height: { ideal: 1080 },
  };
}

/** How long after the decoder starts the camera is tuned: WebKit applies the
 *  extended constraints only once the stream has fully started - asking at
 *  1.5s can land before the camera is ready (html5-qrcode #820, where the
 *  working recipe sleeps 2.25s before applying zoom/focusDistance). */
const TUNE_DELAY_MS = 2250;

/** The reader options: the EAN/UPC symbologies a pantry item wears (EAN-13,
 *  EAN-8, UPC-A, UPC-E, ISBN) and try-harder on - the tilted, hand-held,
 *  downscaled frame is the field case, and the C++ engine pays for the extra
 *  scan rows in single-digit milliseconds. */
const READ_OPTIONS: ReaderOptions = { formats: ['EANUPC'], tryHarder: true };

/** The capabilities the tune reads. WebKit reports zoom (and focusDistance)
 *  as a plain number - the maximum - while Chrome reports a {min,max} range;
 *  the field iPad exposes zoom as the number (getSettings reports zoom 1). */
export interface ScanTrackCapabilities {
  focusMode?: string[];
  pointsOfInterest?: boolean;
  torch?: boolean;
  zoom?: number | { min?: number; max?: number };
  focusDistance?: number | { min?: number; max?: number };
  frameRate?: number;
  width?: number;
  height?: number;
}

/** The track surface the scan reads. lib.dom knows torch, focusMode, zoom
 *  and pointsOfInterest in neither capabilities nor settings, so the shape is
 *  declared here instead of intersecting with MediaStreamTrack (which would
 *  keep the narrower lib.dom signature). */
export type ScanTrack = Omit<MediaStreamTrack, 'getCapabilities' | 'getSettings'> & {
  getCapabilities?: () => ScanTrackCapabilities;
  getSettings?: () => MediaTrackSettings & { focusMode?: string; zoom?: number };
};

/**
 * The one merged constraint call the tune sends. Null when the track names
 * nothing to tune - the defaults already stand. Zoom is clamped at 2x: the
 * wall iPad holds a barcode at arm's length and the digital zoom is the
 * field fix that made the html5-qrcode iPhone cases decode; focus distance
 * goes to the closest the track supports.
 */
export function tuneConstraints(caps: ScanTrackCapabilities): MediaTrackConstraints | null {
  const set: MediaTrackConstraintSet = {};
  const advanced: MediaTrackConstraintSet & { focusMode?: string; focusDistance?: number; zoom?: number } = {};
  if (caps.focusMode?.includes('continuous') === true) advanced.focusMode = 'continuous';
  const zoomMax = typeof caps.zoom === 'number' ? caps.zoom : caps.zoom?.max;
  if (typeof zoomMax === 'number' && zoomMax > 1) advanced.zoom = Math.min(2, zoomMax);
  const focusMin = typeof caps.focusDistance === 'number'
    ? Math.min(1, caps.focusDistance)
    : caps.focusDistance?.min;
  if (typeof focusMin === 'number') advanced.focusDistance = focusMin;
  if (typeof caps.frameRate === 'number') set.frameRate = { ideal: caps.frameRate };
  if (typeof caps.width === 'number' && caps.width > 0) set.width = { ideal: caps.width };
  if (typeof caps.height === 'number' && caps.height > 0) set.height = { ideal: caps.height };
  if (advanced.focusMode === undefined && advanced.zoom === undefined && advanced.focusDistance === undefined
    && set.frameRate === undefined && set.width === undefined && set.height === undefined) {
    return null;
  }
  return { ...set, ...(Object.keys(advanced).length > 0 ? { advanced: [advanced] } : {}) };
}

/** The capture strategies tried in order while the pixels read blank. */
type CaptureMode = 'plain' | 'redraw' | 'attached' | 'cpu';
const CAPTURE_MODES: readonly CaptureMode[] = ['plain', 'redraw', 'attached', 'cpu'];

/** A frame whose sampled luminance range is below this has no signal at all
 *  (every pixel identical - a dead readback or a blank canvas); a camera
 *  frame always carries some contrast. */
const BLANK_RANGE = 8;

/** Consecutive blank frames before the capture switches strategy - one dark
 *  start-up frame must not condemn a working canvas. */
const BLANK_SWITCH_FRAMES = 3;

/** Blank captured frames before the decoder gives up and the manual entry
 *  takes over (~10s at SCAN_TICK_MS). Generous against a dark camera start:
 *  the strategies keep rotating until a real frame arrives, and only a canvas
 *  that never paints in any mode reaches this. */
const BLANK_CAPTURE_GIVE_UP = 80;

interface FrameCapture {
  mode: CaptureMode;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  attached: boolean;
}

/**
 * A capture canvas for one mode. The plain default context is the baseline:
 * the readback-optimised context (willReadFrequently, Safari 18+) is new and
 * a CPU-backed canvas skipping video frames is the open suspect on the wall
 * iPad. redraw covers WebKit #153588 (the first drawImage(video) after start
 * can paint nothing); attached covers a detached canvas never receiving video
 * pixels; cpu keeps the readback-optimised path as the last resort.
 */
function createFrameCapture(mode: CaptureMode, video: HTMLVideoElement): FrameCapture | null {
  const canvas = document.createElement('canvas');
  if (mode === 'attached') {
    canvas.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
    (video.parentElement ?? document.body).appendChild(canvas);
  }
  const ctx = mode === 'cpu'
    ? canvas.getContext('2d', { willReadFrequently: true })
    : canvas.getContext('2d');
  if (!ctx) {
    if (mode === 'attached') canvas.remove();
    return null;
  }
  return { mode, canvas, ctx, attached: mode === 'attached' };
}

/**
 * Min/max luminance over a ~4096-pixel sample of an RGBA frame. Both equal is
 * a blank capture (all zero - transparent black from a dead canvas - or one
 * flat colour); a real camera frame spans a range. The field log carries the
 * pair so a frame the decoder rejects can be told apart from a frame it never
 * got.
 */
export function sampledLumaRange(image: { width: number; height: number; data: ArrayLike<number> }): { min: number; max: number } {
  const data = image.data;
  const pixels = image.width * image.height;
  if (pixels <= 0 || data.length < pixels * 4) return { min: 0, max: 0 };
  const stride = Math.max(1, Math.floor(pixels / 4096)) * 4;
  let min = 255;
  let max = 0;
  for (let i = 0; i < pixels * 4; i += stride) {
    const luma = (306 * (data[i] ?? 0) + 601 * (data[i + 1] ?? 0) + 117 * (data[i + 2] ?? 0) + 512) >> 10;
    if (luma < min) min = luma;
    if (luma > max) max = luma;
  }
  return { min, max };
}

/**
 * One captured frame as a raw P6 (binary RGB) PPM: the header line, then
 * three bytes per pixel, alpha dropped (the decoder sees RGB anyway). The
 * frame dump posts this to /pantry/scan-frame and the server keeps it - a
 * PPM is the one image format the frame-dump probe decodes offline without a
 * browser, so the wall iPad's pixels reach whoever debugs the scanner as a
 * file the engine can be run on.
 */
export function imageToPpm(image: { width: number; height: number; data: ArrayLike<number> }): Uint8Array {
  const { width, height, data } = image;
  const pixels = width * height;
  const header = new TextEncoder().encode(`P6\n${width} ${height}\n255\n`);
  const out = new Uint8Array(header.length + pixels * 3);
  out.set(header, 0);
  let o = header.length;
  for (let i = 0; i < pixels; i += 1) {
    out[o] = data[i * 4] ?? 0;
    out[o + 1] = data[i * 4 + 1] ?? 0;
    out[o + 2] = data[i * 4 + 2] ?? 0;
    o += 3;
  }
  return out;
}

/** Diagnostics state the tick counts feed, read by the field panel. */
export interface ScanDiagnostics {
  ticks: number;
  frames: number;
  findings: number;
  lastCode: string;
  /** The last decode's wall time - the tick's price tag: TRY_HARDER scans
   *  every row of the frame, and the number says whether a tick fits the
   *  cadence or the decoder is the bottleneck. */
  lastDecodeMs: number;
  /** The capture strategy currently feeding the decoder - empty until the
   *  first frame. Named in the field panel and the session log. */
  captureMode: string;
  /** Sampled luminance range of the last captured frame; both equal is a
   *  blank readback (a canvas problem), not a soft barcode. */
  pixelMin: number;
  pixelMax: number;
}

export interface ScanSession {
  stop: () => void;
  setTorch: (on: boolean) => void;
  hasTorch: boolean;
  readonly track: ScanTrack;
  readonly diagnostics: ScanDiagnostics;
  /** The canvas the decoder reads its pixels from, for the field panel - the
   *  panel shows this exact frame, not a separate video copy. */
  readonly frameCanvas: HTMLCanvasElement | null;
  /** The last frame handed to the decoder, encoded as P6 PPM and posted to
   *  /pantry/scan-frame (the panel's button, the first decode, the give-up).
   *  Resolves true when the server stored it - the field evidence for a scan
   *  that finds nothing. */
  dumpFrame: () => Promise<boolean>;
  /** Dump-on-confirm + template pool harvest: the frame dump fires on every
   *  confirmed code (the confirm frame is the one the HRI harvest reads), and
   *  a 13-digit EAN-13 additionally seeds /pantry/scan-pool with its HRI glyph
   *  templates, labeled by the code itself. Best-effort: a harvest that finds
   *  nothing is a missed seed, never a scan failure. */
  harvestCode: (code: string) => Promise<void>;
}

/**
 * Camera + decoder: zxing-cpp on the frames drawn from the stream. The return
 * value stops both - the stream and the scan loop - and may run more than
 * once (back to the scan).
 */
async function startScan(
  video: HTMLVideoElement,
  onCode: (code: string) => void,
  signal: AbortSignal,
  facing: ScanFacing = 'environment',
  onDecoderDown?: () => void,
  diag?: ScanDiagLog,
): Promise<ScanSession> {
  const constraints = cameraConstraints(facing);
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: constraints, audio: false });
  } catch (err) {
    // Denied, none, busy: the caller shows the manual entry - the session log
    // is the only place this failure is ever written down, so it goes out now.
    diag?.note('camera-error', { facing, name: String((err as Error | undefined)?.name ?? err), message: String((err as Error | undefined)?.message ?? err).slice(0, 300) });
    diag?.flush('camera-error');
    throw err;
  }
  if (signal.aborted) {
    stream.getTracks().forEach((track) => track.stop());
    throw new DOMException('aborted', 'AbortError');
  }
  video.srcObject = stream;
  video.muted = true;
  await video.play().catch(() => undefined);

  // lib.dom knows torch neither in the capabilities nor the constraint set:
  // the reads go through the ScanTrack shape at the call site.
  const track = stream.getVideoTracks()[0] as unknown as ScanTrack;
  const hasTorch = Boolean(track.getCapabilities?.()?.torch);
  // What the camera actually runs with - the settings are the track's own
  // answer: the real resolution and frame rate, the facing it picked, the
  // device behind it. The field report starts here.
  diag?.note('camera', { facing, settings: track.getSettings?.() ?? null });

  let stopped = false;
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  let tuneTimer: ReturnType<typeof setTimeout> | undefined;
  let tuneSettingsTimer: ReturnType<typeof setTimeout> | undefined;
  let capture: FrameCapture | null = null;
  let releaseCapture: (() => void) | undefined;
  const diagnostics: ScanDiagnostics = {
    ticks: 0, frames: 0, findings: 0, lastCode: '', lastDecodeMs: 0, captureMode: '', pixelMin: 0, pixelMax: 0,
  };
  // The last frame the decoder saw (an ImageData is a copy, nothing keeps
  // painting over it): the frame dump posts exactly these pixels. The tick
  // (inside startDecoder) fills it; the dump lives here because the session
  // hands dumpFrame to the dialog.
  let lastImage: ImageData | null = null;
  /**
   * The frame dump: the exact ImageData handed to readBarcodes, as P6 PPM,
   * to /pantry/scan-frame. Fire-and-forget - a dump that fails is a missed
   * piece of evidence, never a scan failure - and the session log names
   * every attempt, the file the server kept or the error that stopped it.
   */
  const dumpFrame = async (): Promise<boolean> => {
    if (stopped || signal.aborted || !lastImage) return false;
    try {
      const res = await api.rawPost('/pantry/scan-frame', imageToPpm(lastImage), { 'Content-Type': 'application/x-ppm' });
      const file = (res as { data?: { file?: string | null } } | null)?.data?.file ?? null;
      diag?.note('frame-dump', { file, w: lastImage.width, h: lastImage.height });
      return Boolean(file);
    } catch (err) {
      diag?.note('frame-dump-error', { message: String((err as Error | undefined)?.message ?? err).slice(0, 200) });
      return false;
    }
  };
  /**
   * One HRI engine call with the engine trace on: the lines ride the session
   * log as a single capped event, so a field failure - harvest 0, a wrong
   * readback - is diagnosable from the log alone, no frame dump needed. The
   * trace is off again whether the call returns or throws.
   */
  const tracedHri = <T>(where: string, data: Record<string, unknown>, fn: () => T): T => {
    setHriTrace(true);
    try {
      return fn();
    } finally {
      diag?.note('hri-trace', {
        where,
        ...data,
        lines: hriTraceDump().slice(-DIAG_HRI_TRACE_LINES),
      });
      setHriTrace(false);
    }
  };
  /**
   * Dump-on-confirm + pool harvest, run when a code confirms - before
   * stop() disarms the dump guard. The confirmed frame is the last frame
   * the decoder saw, exactly what the HRI harvest reads: it dumps like any
   * other, and a 13-digit EAN-13 additionally seeds the template pool with
   * the frame's HRI glyphs, labeled by the code zxing just proved. Every
   * part is fire-and-forget - the pool POST is the phone's contribution to
   * the kiosk's rescue, and a failed one is a missed seed.
   */
  const harvestCode = async (code: string): Promise<void> => {
    void dumpFrame();
    if (!lastImage || !/^\d{13}$/.test(code)) return;
    try {
      const templates = tracedHri('harvest', { code }, () => harvestTemplates(lastImage, code));
      const count = Object.keys(templates).length;
      diag?.note('pool-harvest', { code, templates: count });
      if (count) await api.post('/pantry/scan-pool', { templates });
    } catch (err) {
      diag?.note('pool-harvest-error', { message: String((err as Error | undefined)?.message ?? err).slice(0, 200) });
    }
  };

  // The extended constraints - the camera's whole toolkit - go out in ONE
  // merged call, but only once the stream has run for a moment: WebKit
  // applies them once the track is live, and asking before that is asking
  // the defaults (html5-qrcode's issue #820 and the iOS threads behind it).
  // What goes out depends on what the track says it supports, so a camera
  // without the extended constraints keeps its defaults.
  const tuneTrack = (): void => {
    if (stopped) return;
    const caps = track.getCapabilities?.() ?? {};
    const constraints = tuneConstraints(caps);
    if (!constraints) return; // the track says nothing: the defaults already stand
    // The log keeps the capabilities and what was asked of them: a zoom cap
    // read as a range where WebKit reports a number is a silent no-op, and
    // the next field log has to show whether the tune landed.
    diag?.note('tune', {
      caps: {
        focusMode: caps.focusMode ?? null,
        zoom: caps.zoom ?? null,
        focusDistance: caps.focusDistance ?? null,
        frameRate: caps.frameRate ?? null,
        width: caps.width ?? null,
        height: caps.height ?? null,
      },
      constraints,
    });
    void track.applyConstraints?.(constraints)
      .then(() => {
        if (stopped) return;
        tuneSettingsTimer = setTimeout(() => {
          if (stopped) return;
          const s = track.getSettings?.();
          diag?.note('tune-settings', {
            width: s?.width ?? null,
            height: s?.height ?? null,
            frameRate: s?.frameRate ?? null,
            zoom: s?.zoom ?? null,
            focusMode: s?.focusMode ?? null,
          });
        }, 500);
      })
      .catch(() => undefined);
  };

  // lib.dom knows focusMode and pointsOfInterest neither - the same cast
  // pattern as torch. Continuous focus from the first frame, and the nudge
  // aims the focus at the centre of the frame when a code is first seen:
  // field reports - the wall camera hunted focus at arm's length, the
  // phone refocused on the background while the barcode sat centre-frame.
  // Both are best-effort: a camera without the extended constraints keeps
  // its focus, a rejected constraint keeps the scan running.
  const focusCaps = track.getCapabilities?.();
  const hasPointsOfInterest = focusCaps?.pointsOfInterest === true;
  if (focusCaps?.focusMode?.includes('continuous') === true) {
    const focusConstraint: { advanced: Array<MediaTrackConstraintSet & { focusMode?: string }> } = { advanced: [{ focusMode: 'continuous' }] };
    void track.applyConstraints?.(focusConstraint as MediaTrackConstraints).catch(() => undefined);
  }
  const nudgeFocus = (): void => {
    if (stopped || !hasPointsOfInterest) return;
    const poiConstraint: { advanced: Array<MediaTrackConstraintSet & { pointsOfInterest?: Array<{ x: number; y: number }> }> } = { advanced: [{ pointsOfInterest: [{ x: 0.5, y: 0.5 }] }] };
    void track.applyConstraints?.(poiConstraint as MediaTrackConstraints).catch(() => undefined);
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (scanTimer) clearTimeout(scanTimer);
    if (tuneTimer) clearTimeout(tuneTimer);
    if (tuneSettingsTimer) clearTimeout(tuneSettingsTimer);
    releaseCapture?.();
    releaseCapture = undefined;
    stream.getTracks().forEach((item) => item.stop());
    video.srcObject = null;
  };

  let torchOn = false;
  const setTorch = (on: boolean) => {
    if (!hasTorch || stopped) return;
    torchOn = on;
    const torchConstraint: { advanced: Array<MediaTrackConstraintSet & { torch?: boolean }> } = { advanced: [{ torch: on }] };
    void track.applyConstraints?.(torchConstraint as MediaTrackConstraints).catch(() => { torchOn = !on; });
  };

  signal.addEventListener('abort', stop, { once: true });

  // The decoder: zxing-cpp (WebAssembly) on the stream's frames. Each tick
  // draws the video into a canvas and hands the ImageData to readBarcodes;
  // the C++ line scanners cross the whole frame at many angles, so a tilted
  // label decodes without the 90-degree retries, and a miss costs 2-8ms
  // instead of the JS engine's 50-100. The dynamic import keeps the package
  // out of the main chunk (vendor-policy counts the module graph, not
  // dependencies); the wasm itself is prepared with a locateFile override -
  // the library default points at a CDN, and a pantry on a LAN must not need
  // the internet to scan - so it loads from /vendor/zxing/, copied by the
  // build next to the bundle. When the import or the wasm fails the stream
  // stays open - the report goes the same way as a dead camera:
  // onDecoderDown, the dialog shows the manual entry.
  const startDecoder = async (): Promise<void> => {
    let readerApi: typeof import('zxing-wasm/reader') | undefined;
    try {
      readerApi = await import('zxing-wasm/reader');
      await readerApi.prepareZXingModule({
        overrides: { locateFile: (file: string) => `/vendor/zxing/${file}` },
        fireImmediately: true,
      });
      diag?.note('decoder-ready', { locateFile: '/vendor/zxing/' });
    } catch (err) {
      // import or prepare - which one is named by what was there when it
      // threw. The stack rides along: on the kiosk this is the only place
      // the failure is ever written down.
      diag?.note(readerApi ? 'prepare-error' : 'import-error', {
        name: String((err as Error | undefined)?.name ?? err),
        message: String((err as Error | undefined)?.message ?? err).slice(0, 300),
        stack: String((err as Error | undefined)?.stack ?? '').slice(0, 800),
      });
      diag?.flush('decoder-down');
      if (!stopped && !signal.aborted) onDecoderDown?.();
      return;
    }
    // The catch returned, so the module is there; the const keeps the
    // narrowing for the tick closure below (a captured let would not).
    const reader = readerApi;
    if (!reader) return;
    if (stopped || signal.aborted) return;
    // The frame goes through a capture canvas the video's size, resized when
    // a late constraint changes it - a stale canvas decodes the wrong
    // rectangle forever. The strategy is picked from the pixels themselves:
    // a blank readback switches to the next capture mode, the first real
    // frame locks the winning mode in (see createFrameCapture for the modes).
    let canvasWidth = 0;
    let canvasHeight = 0;
    let decodeInFlight = false;
    let blankFrames = 0;
    let reportedDown = false;
    let firstFrame = false;
    let firstDecodeDone = false;
    let captureLocked = false;
    let captureFailed = false;
    let blankCaptureFrames = 0;
    let blankCaptureTotal = 0;
    let captureModeIndex = 0;
    const dropCapture = (): void => {
      if (!capture) return;
      if (capture.attached) capture.canvas.remove();
      capture.canvas.width = 0;
      capture.canvas.height = 0;
      capture = null;
    };
    releaseCapture = dropCapture;
    const ensureCapture = (): FrameCapture | null => {
      if (capture) return capture;
      // Try every strategy from the current index (wrapping) so a failed
      // context in one mode cannot strand the scan before the next mode.
      for (let tried = 0; tried < CAPTURE_MODES.length; tried += 1) {
        const next = createFrameCapture(CAPTURE_MODES[captureModeIndex]!, video);
        if (next) {
          capture = next;
          diagnostics.captureMode = next.mode;
          diag?.note('capture', { mode: next.mode });
          return next;
        }
        captureModeIndex = (captureModeIndex + 1) % CAPTURE_MODES.length;
      }
      return null;
    };
    const sizeCapture = (active: FrameCapture): void => {
      if (active.canvas.width !== canvasWidth) active.canvas.width = canvasWidth;
      if (active.canvas.height !== canvasHeight) active.canvas.height = canvasHeight;
    };
    const readCapture = (active: FrameCapture): ImageData => {
      active.ctx.drawImage(video, 0, 0, canvasWidth, canvasHeight);
      if (active.mode === 'redraw') active.ctx.drawImage(video, 0, 0, canvasWidth, canvasHeight);
      return active.ctx.getImageData(0, 0, canvasWidth, canvasHeight);
    };
    const rotateCapture = (active: FrameCapture, min: number, max: number): FrameCapture | null => {
      const from = active.mode;
      dropCapture();
      captureModeIndex = (captureModeIndex + 1) % CAPTURE_MODES.length;
      const next = ensureCapture();
      if (next) diag?.note('capture-switch', { from, to: next.mode, min, max });
      return next;
    };
    const giveUp = (detail: Record<string, unknown>): void => {
      if (reportedDown) return;
      reportedDown = true;
      diag?.note('giveup', detail);
      // The last frame of a session that never confirmed is the one worth
      // keeping: it goes to the server before the fallback takes over.
      void dumpFrame();
      diag?.flush('decoder-down');
      // The HRI rescue before the fallback: zxing could not focus the bars
      // (the kiosk case), but the digits under them may still read. The pool
      // the phones seeded classifies them and the check digit repairs the
      // low-confidence readings - the manual fallback only shows when that
      // fails too. An unreachable pool, an empty pool or a frame without a
      // readable digit band degrades to the fallback, never to a throw.
      if (!lastImage) {
        onDecoderDown?.();
        return;
      }
      const frame = lastImage;
      void (async () => {
        let code: string | null = null;
        try {
          const res = await api.get('/pantry/scan-pool');
          const pool = (res as { data?: unknown } | null)?.data ?? {};
          code = tracedHri('readback', {}, () => readCodeFromFrame(frame, pool));
        } catch {
          code = null;
        }
        if (code) {
          diag?.note('hri-code', { code });
          onCode(code);
        } else {
          diag?.note('hri-code', { code: null });
          onDecoderDown?.();
        }
      })();
    };
    const noteBlankFrame = (): void => {
      blankFrames += 1;
      if (blankFrames >= FRAME_GIVE_UP) giveUp({ blankFrames });
    };
    // Multi-frame confirmation: one frame's reading is a guess - glare, a
    // reflection, a half-seen stripe - and the guess is what filled the
    // blank-form lookups. The same code across CONFIRM_HITS frames is a
    // barcode and fires; a code that stops appearing expires, so a stale
    // one-off sighting cannot ride along into the next scan. Sightings are
    // matched by code alone: the frame is the whole picture, so the code
    // may sit anywhere in it and move between frames - the object is
    // hand-held and cannot sit still, and the expiry window outlasts the
    // wobble.
    const candidates = new Map<string, { hits: number; lastSeen: number }>();
    const noteSighting = (code: string): void => {
      const now = Date.now();
      for (const [stale, entry] of candidates) {
        if (now - entry.lastSeen > CANDIDATE_EXPIRY_MS) candidates.delete(stale);
      }
      const entry = candidates.get(code) ?? { hits: 0, lastSeen: 0 };
      entry.hits += 1;
      entry.lastSeen = now;
      candidates.set(code, entry);
      if (entry.hits === 1) nudgeFocus(); // the barcode is centre-frame: aim the focus at it
      if (entry.hits >= CONFIRM_HITS) {
        candidates.clear();
        diag?.note('sighting', { code, hits: entry.hits });
        onCode(code);
      }
    };
    const tick = (): void => {
      if (stopped || signal.aborted || captureFailed) return;
      scanTimer = setTimeout(tick, SCAN_TICK_MS);
      diagnostics.ticks += 1;
      // readyState >= 2 (HAVE_CURRENT_DATA) and both dimensions are the two
      // conditions for a real frame - everything before that draws nothing.
      if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        noteBlankFrame();
        return;
      }
      // The first real frame: the stream is live, the decoder's work begins.
      // Its dimensions and the track's frame rate are the field report's
      // first two facts.
      if (!firstFrame) {
        firstFrame = true;
        diag?.note('first-frame', { w: video.videoWidth, h: video.videoHeight, fps: track.getSettings?.().frameRate ?? null });
      }
      // A constraint that lands late (the tune's, or the camera's own
      // switch) changes the dimensions under the canvas - a stale canvas
      // decodes the wrong rectangle forever. Resizing is cheap; a wrong
      // frame is not (sizeCapture applies it to whichever capture is active).
      if (video.videoWidth !== canvasWidth || video.videoHeight !== canvasHeight) {
        canvasWidth = video.videoWidth;
        canvasHeight = video.videoHeight;
      }
      // The previous frame still decoding: the skip keeps one decode in
      // flight, so a slow frame delays the next attempt instead of stacking.
      if (decodeInFlight) return;
      diagnostics.frames += 1;
      decodeInFlight = true;
      const decodeStartedAt = performance.now();
      void (async () => {
        try {
          let active = ensureCapture();
          if (!active) {
            captureFailed = true;
            diag?.note('canvas-error');
            giveUp({ canvas: true });
            return;
          }
          sizeCapture(active);
          let image = readCapture(active);
          lastImage = image;
          let range = sampledLumaRange(image);
          // A blank frame is a dead capture, not a soft barcode: after a few
          // blank frames in a row the capture rotates to the next strategy
          // and reads once more in the same tick. The strategies cycle (a
          // dark start must not park the scan on the one broken mode) and the
          // first real frame locks the winning strategy in.
          if (!captureLocked) {
            if (range.max - range.min >= BLANK_RANGE) {
              captureLocked = true;
              blankCaptureFrames = 0;
              diag?.note('capture-ok', { mode: active.mode, min: range.min, max: range.max, frames: diagnostics.frames });
            } else {
              blankCaptureFrames += 1;
              blankCaptureTotal += 1;
              if (blankCaptureTotal >= BLANK_CAPTURE_GIVE_UP) {
                giveUp({ blankFrames: blankCaptureTotal, captureMode: active.mode });
                return;
              }
              if (blankCaptureFrames >= BLANK_SWITCH_FRAMES) {
                blankCaptureFrames = 0;
                const switched = rotateCapture(active, range.min, range.max);
                if (!switched) {
                  captureFailed = true;
                  diag?.note('canvas-error');
                  giveUp({ canvas: true });
                  return;
                }
                active = switched;
                sizeCapture(active);
                image = readCapture(active);
                lastImage = image;
                range = sampledLumaRange(image);
                if (range.max - range.min >= BLANK_RANGE) {
                  captureLocked = true;
                  diag?.note('capture-ok', { mode: active.mode, min: range.min, max: range.max, frames: diagnostics.frames });
                }
              }
            }
          }
          diagnostics.captureMode = active.mode;
          diagnostics.pixelMin = range.min;
          diagnostics.pixelMax = range.max;
          const results = await reader.readBarcodes(image, READ_OPTIONS);
          diagnostics.lastDecodeMs = Math.round(performance.now() - decodeStartedAt);
          if (!firstDecodeDone) {
            firstDecodeDone = true;
            diag?.note('decode-first', {
              ms: diagnostics.lastDecodeMs, w: canvasWidth, h: canvasHeight, hits: results.length,
              mode: active.mode, px: [range.min, range.max],
            });
            // The frame the decoder first saw: the field evidence for a scan
            // that runs and finds nothing - the panel's button is the manual
            // second chance at it.
            void dumpFrame();
          }
          const code = results[0]?.text;
          if (code) {
            captureLocked = true;
            diagnostics.findings += 1;
            diagnostics.lastCode = code;
            noteSighting(code);
          }
        } catch (err) {
          // The empty frame is the everyday case: readBarcodes returns [] -
          // no error, no give-up. Anything thrown (a frame the engine
          // rejects, a dead canvas, a lost wasm instance) counts toward the
          // give-up, the same as frames without pixels.
          diagnostics.lastDecodeMs = Math.round(performance.now() - decodeStartedAt);
          diag?.noteThrow(err, diagnostics.lastDecodeMs);
          noteBlankFrame();
        } finally {
          decodeInFlight = false;
        }
      })();
    };
    // The tune goes out once the stream has run for a moment (#820): the
    // first real frame is the signal the track is live.
    tuneTimer = setTimeout(tuneTrack, TUNE_DELAY_MS);
    tick();
  };
  void startDecoder();

  return {
    stop,
    setTorch,
    hasTorch,
    track,
    diagnostics,
    dumpFrame,
    harvestCode,
    get frameCanvas() { return capture?.canvas ?? null; },
  };
}

// --------------------------------------------------------
// The dialog
// --------------------------------------------------------

type Stage = 'scan' | 'progress' | 'form';

export async function openBarcodeScanModal(): Promise<void> {
  if (readOnly()) return;
  primeAudio();
  const settings = await loadScanSettings();
  const template = settings.template;
  let facing: ScanFacing = settings.facing;

  let stage: Stage = 'scan';
  let session: ScanSession | null = null;
  let lastCode = '';
  let lastCodeAt = 0;
  let foundProduct: OffProduct | null = null;
  let foundCode = '';
  // The session log: this dialog's buffer of what happened, posted to
  // /pantry/scan-diagnostics when the session ends (the decoder goes down,
  // a code confirms, the dialog closes). One log per open dialog - a flip
  // restarts the stream, not the log.
  const diag = createScanDiagLog();
  diag.note('open', { facing: settings.facing, template: template ? 'set' : 'none' });
  // The dialog is open until onClose runs. handleCode must NOT close it from
  // formStage.hidden: setStage('progress') hides the form itself, so asking
  // about the lookup's answer would always be "closed".
  let dialogOpen = true;

  // --- The elements the stage switch and the save need -----------------------
  let videoEl: HTMLVideoElement | null = null;
  let scanStage: HTMLElement | null = null;
  let progressStage: HTMLElement | null = null;
  let formStage: HTMLElement | null = null;
  let footerEl: HTMLElement | null = null;
  let cameraBox: HTMLElement | null = null;
  let fallbackBox: HTMLElement | null = null;
  let torchBtn: HTMLButtonElement | null = null;
  let flipBtn: HTMLButtonElement | null = null;
  let diagBtn: HTMLButtonElement | null = null;
  let dumpBtn: HTMLButtonElement | null = null;

  function setStage(next: Stage): void {
    stage = next;
    if (scanStage) scanStage.hidden = next !== 'scan';
    if (progressStage) progressStage.hidden = next !== 'progress';
    if (formStage) formStage.hidden = next !== 'form';
    if (!footerEl) return;
    footerEl.hidden = next === 'progress';
    footerEl.replaceChildren();
    if (next === 'scan') {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'btn btn--secondary';
      cancel.dataset.action = 'close-modal';
      cancel.textContent = t('common.cancel');
      footerEl.append(cancel);
    } else if (next === 'form') {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'btn btn--secondary';
      cancel.dataset.action = 'close-modal';
      cancel.textContent = t('common.cancel');
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'btn btn--primary';
      add.id = 'pantry-scan-save';
      add.textContent = t('common.add');
      footerEl.append(cancel, add);
    }
    if (window.lucide && footerEl) window.lucide.createIcons({ el: footerEl });
  }

  function showFallback(message: string, hint?: string): void {
    if (cameraBox) cameraBox.hidden = true;
    if (flipBtn) flipBtn.hidden = true;
    if (torchBtn) torchBtn.hidden = true;
    if (diagBtn) diagBtn.hidden = true;
    if (dumpBtn) dumpBtn.hidden = true;
    if (!fallbackBox) return;
    fallbackBox.hidden = false;
    const text = fallbackBox.querySelector('.barcode-scan__fallback-text');
    if (text) text.textContent = hint ? `${message} ${hint}` : message;
    const input = fallbackBox.querySelector<HTMLInputElement>('#pantry-scan-code');
    if (input) {
      input.value = foundCode;
      requestAnimationFrame(() => input.focus());
    }
  }

  /** The shared path from code to form - scan and manual entry alike. */
  async function handleCode(raw: string, source: 'scan' | 'manual' = 'scan'): Promise<void> {
    const code = String(raw || '').trim();
    if (!code) return;
    if (code === lastCode && Date.now() - lastCodeAt < DUPLICATE_GUARD_MS) return;
    lastCode = code;
    lastCodeAt = Date.now();
    foundCode = code;
    diag.note('code', { code, source });
    beep();
    // Dump-on-confirm + pool harvest: both read the last frame, and stop()
    // would disarm the dump guard - harvestCode runs before it.
    void session?.harvestCode(code);
    session?.stop();
    session = null;
    setStage('progress');
    foundProduct = await lookupProduct(code);
    diag.note('lookup', { code, found: Boolean(foundProduct) });
    if (!formStage || !dialogOpen) return; // the dialog is already closed
    fillForm();
    setStage('form');
  }

  /**
   * The flip button on the box: the stream restarted with the other facing.
   * Stored per PUT on the CALLER's own key - every member may write the
   * facing, the flip survives the next open even on the wall tablet's member
   * account. The flip is never the failure case: if the new stream fails,
   * the manual entry stays.
   */
  async function flipCamera(): Promise<void> {
    if (!videoEl || stage !== 'scan') return;
    primeAudio(); // a tap on the flip button is a gesture - take the context with it
    facing = facing === 'environment' ? 'user' : 'environment';
    diag.note('flip', { facing });
    const flipSignal = new AbortController();
    session?.stop();
    session = null;
    try {
      const scanned = await startScan(videoEl, (code) => void handleCode(code), flipSignal.signal, facing, () => showFallback(t('extensions.pantry-scan.manualFallback'), t('extensions.pantry-scan.hriHint')), diag);
      if (!dialogOpen) { scanned.stop(); return; } // the dialog is already closed
      session = scanned;
      if (scanned.hasTorch && torchBtn) torchBtn.hidden = false;
      else if (torchBtn) torchBtn.hidden = true;
    } catch {
      showFallback(t('extensions.pantry-scan.cameraError'));
    }
    if (flipBtn) flipBtn.setAttribute('aria-pressed', facing === 'user' ? 'true' : 'false');
    // The new facing holds from here on, locally and in sync_config - the PUT
    // writes the facing for members too, the template stays the admin's.
    void api.put('/pantry/scan-settings', { facing }).catch(() => undefined);
  }

  function fillForm(): void {
    if (!formStage) return;
    const product = foundProduct;
    const nameInput = formStage.querySelector<HTMLInputElement>('#pantry-name')!;
    const quantityInput = formStage.querySelector<HTMLInputElement>('#pantry-quantity')!;
    const unitSelect = formStage.querySelector<HTMLSelectElement>('#pantry-unit')!;
    const locationSelect = formStage.querySelector<HTMLSelectElement>('#pantry-location')!;
    const categorySelect = formStage.querySelector<HTMLSelectElement>('#pantry-category')!;
    const expiresEl = formStage.querySelector<HTMLElement & { value: string }>('#pantry-expires')!;
    const hint = formStage.querySelector<HTMLElement>('.barcode-scan__form-hint');

    const parsed = product ? parseOffQuantity(product.quantity) : null;
    quantityInput.value = parsed ? String(parsed.quantity) : '1';
    unitSelect.value = parsed ? parsed.unit : 'pcs';
    locationSelect.value = '';
    categorySelect.value = product ? matchCategory(product.categories_tags) : (state.categories.find((cat) => cat.name === DEFAULT_CATEGORY_NAME)?.name ?? state.categories[0]?.name ?? DEFAULT_CATEGORY_NAME);
    expiresEl.value = product ? (validDateKey(product.best_before_date) || '') : '';

    const brand = (product?.brands || '').split(',')[0].trim();
    const item = (product?.product_name || product?.generic_name || '').trim();
    nameInput.value = applyTemplate(template, {
      brand,
      item,
      quantity: quantityInput.value,
      category: categorySelect.value,
    });
    if (hint) hint.hidden = Boolean(product);
  }

  // --- The field panel: a kiosk cannot open a console -------------------------
  // The button on the camera box opens this panel: the decoder's own frame
  // (its capture canvas, the exact pixels handed to zxing), the track's live
  // settings and the counters. A blank panel while the preview shows the
  // camera is a dead canvas readback; a sharp panel with findings 0 is the
  // decoder's verdict on the picture; a blurry one is the camera.
  const DIAG_REFRESH_MS = 250;
  let diagOpen = false;
  let diagTimer: ReturnType<typeof setTimeout> | undefined;
  let diagCanvas: HTMLCanvasElement | null = null;
  let diagStats: HTMLElement | null = null;
  let diagSettings: HTMLElement | null = null;

  function drawDiagnostics(): void {
    if (!diagOpen || !diagCanvas || !videoEl) return;
    const w = videoEl.videoWidth;
    const h = videoEl.videoHeight;
    if (w && h) {
      if (diagCanvas.width !== w) diagCanvas.width = w;
      if (diagCanvas.height !== h) diagCanvas.height = h;
      const decodeFrame = session?.frameCanvas;
      const source = decodeFrame && decodeFrame.width === w && decodeFrame.height === h ? decodeFrame : videoEl;
      diagCanvas.getContext('2d')?.drawImage(source, 0, 0, w, h);
    }
    if (diagStats) {
      const d = session?.diagnostics;
      const capture = d && d.frames ? ` | px ${d.pixelMin}-${d.pixelMax} ${d.captureMode}` : '';
      diagStats.textContent = `ticks ${d?.ticks ?? 0} | frames ${d?.frames ?? 0} | findings ${d?.findings ?? 0}${d?.lastCode ? ` | last ${d.lastCode}` : ''}${d?.frames ? ` | decode ${d.lastDecodeMs}ms` : ''}${capture}`;
    }
    if (diagSettings) {
      const caps = session?.track.getCapabilities?.();
      const s = session?.track.getSettings?.();
      diagSettings.textContent = [
        `${s?.width ?? '?'}x${s?.height ?? '?'}`,
        `${Math.round(s?.frameRate ?? 0)}fps`,
        `zoom ${s?.zoom ?? '?'}`,
        `focus ${s?.focusMode ?? '?'}`,
        caps?.focusMode?.includes('continuous') ? 'continuous available' : 'no continuous',
      ].join(' | ');
    }
  }

  function refreshDiagnostics(): void {
    if (!diagOpen) return;
    drawDiagnostics();
    diagTimer = setTimeout(refreshDiagnostics, DIAG_REFRESH_MS);
  }

  function toggleDiagnostics(): void {
    primeAudio(); // a tap on the button is a gesture - take the context with it
    diagOpen = !diagOpen;
    if (diagCanvas) diagCanvas.hidden = !diagOpen;
    if (diagStats) diagStats.hidden = !diagOpen;
    if (diagSettings) diagSettings.hidden = !diagOpen;
    if (dumpBtn) dumpBtn.hidden = !diagOpen;
    if (diagTimer) { clearTimeout(diagTimer); diagTimer = undefined; }
    if (diagOpen) refreshDiagnostics();
  }

  /**
   * The panel's dump button: the frame the decoder sees RIGHT NOW goes to
   * the server as a PPM - the manual second chance beside the automatic
   * dumps (first decode, give-up). The toast says what happened; the
   * session log names the file.
   */
  async function dumpCurrentFrame(): Promise<void> {
    const ok = await session?.dumpFrame();
    showToast(
      ok ? t('extensions.pantry-scan.dumpSaved') : t('extensions.pantry-scan.dumpFailed'),
      ok ? 'success' : 'danger',
    );
  }

  async function saveScan(panel: HTMLElement): Promise<void> {
    const saveBtn = panel.querySelector<HTMLButtonElement>('#pantry-scan-save');
    const nameInput = panel.querySelector<HTMLInputElement>('#pantry-name');
    if (!saveBtn || !nameInput) return;
    const name = nameInput.value.trim();
    if (!name) {
      reportFieldError(nameInput, t('common.nameRequired'));
      return;
    }
    const payload: PantryItemPayload = {
      name,
      quantity: normalizePantryQuantity(panel.querySelector<HTMLInputElement>('#pantry-quantity')!.value, { fallback: 1 }),
      unit: panel.querySelector<HTMLSelectElement>('#pantry-unit')!.value,
      location_id: Number(panel.querySelector<HTMLSelectElement>('#pantry-location')!.value) || null,
      category: panel.querySelector<HTMLSelectElement>('#pantry-category')!.value,
      expires_on: panel.querySelector<HTMLElement & { value: string }>('#pantry-expires')!.value || null,
      notes: null,
    };

    saveBtn.disabled = true;
    try {
      const res = await api.post('/pantry', payload);
      state.items.push(res.data);
      diag.note('confirm', { code: foundCode, name });
      diag.flush('confirm');
      await reloadAfterSave(() => loadPantry());
      // Close only THIS dialog, not one that opened during the request
      // (#1997) - like saveItem() in dialogs/item.ts.
      await dialog.close({ force: true });
      renderFilters();
      pantryHooks.renderList!({ motion: true });
      showToast(t('pantry.created'), 'success');
    } catch (err) {
      saveBtn.disabled = false;
      showToast(errorSentence(err), 'danger');
    }
  }

  const unitOptions = PANTRY_UNITS.map((unit: string) => html`<option value="${unit}">${unitLabel(unit)}</option>`);
  const locationOptions = state.locations.map((loc) => html`<option value="${loc.id}">${locationLabel(loc.name)}</option>`);
  const categoryOptions = state.categories.map((cat) => html`<option value="${cat.name}">${cat.name}</option>`);

  const dialog: DialogHandle = openModal({
    title: t('extensions.pantry-scan.title'),
    size: 'lg',
    staged: true,
    initialFocus: 'none',
    mount: (body: HTMLElement, lifecycle: { signal: AbortSignal }) => {
      draw(body, html`
        <div class="barcode-scan" id="pantry-scan-stages">
          <div class="barcode-scan__stage" data-scan-stage="scan">
            <div class="barcode-scan__camera" id="pantry-scan-camera">
              <video class="barcode-scan__video" playsinline muted autoplay></video>
              <div class="barcode-scan__frame" aria-hidden="true"></div>
              <button type="button" class="barcode-scan__flip btn btn--icon" id="pantry-scan-flip"
                      aria-label="${t('extensions.pantry-scan.flipCamera')}" title="${t('extensions.pantry-scan.flipCamera')}" hidden>
                <i data-lucide="switch-camera" aria-hidden="true"></i>
              </button>
              <button type="button" class="barcode-scan__torch btn btn--icon" id="pantry-scan-torch"
                      aria-label="${t('extensions.pantry-scan.torch')}" title="${t('extensions.pantry-scan.torch')}" hidden>
                <i data-lucide="flashlight" aria-hidden="true"></i>
              </button>
              <button type="button" class="barcode-scan__diag btn btn--icon" id="pantry-scan-diag"
                      aria-label="${t('extensions.pantry-scan.diagnostics')}" title="${t('extensions.pantry-scan.diagnostics')}" hidden>
                <i data-lucide="activity" aria-hidden="true"></i>
              </button>
            </div>
            <canvas class="barcode-scan__diag-canvas" id="pantry-scan-diag-canvas" hidden></canvas>
            <p class="barcode-scan__diag-stats form-hint" id="pantry-scan-diag-stats" hidden></p>
            <p class="barcode-scan__diag-settings form-hint" id="pantry-scan-diag-settings" hidden></p>
            <button type="button" class="btn btn--secondary barcode-scan__dump" id="pantry-scan-dump" hidden>
              <i data-lucide="image-down" class="icon-sm" aria-hidden="true"></i>${t('extensions.pantry-scan.dumpFrame')}
            </button>
            <div class="barcode-scan__fallback" id="pantry-scan-fallback" hidden>
              <i data-lucide="camera-off" class="icon-lg" aria-hidden="true"></i>
              <p class="barcode-scan__fallback-text form-hint"></p>
              <div class="form-group">
                <label class="form-label" for="pantry-scan-code">${t('extensions.pantry-scan.codeLabel')}</label>
                <input id="pantry-scan-code" class="form-input" type="text" inputmode="numeric" autocomplete="off"
                       placeholder="${t('extensions.pantry-scan.codePlaceholder')}">
              </div>
              <button type="button" class="btn btn--secondary" id="pantry-scan-manual-lookup">
                <i data-lucide="search" class="icon-sm" aria-hidden="true"></i>${t('extensions.pantry-scan.lookup')}
              </button>
            </div>
            <p class="barcode-scan__hint form-hint">${t('extensions.pantry-scan.scanHint')}</p>
            <button type="button" class="btn btn--secondary barcode-scan__manual" id="pantry-scan-manual-entry">
              <i data-lucide="keyboard" class="icon-sm" aria-hidden="true"></i>${t('extensions.pantry-scan.manualEntry')}
            </button>
          </div>
          <div class="barcode-scan__stage barcode-scan__stage--progress" data-scan-stage="progress" hidden>
            <span class="barcode-scan__spinner" aria-hidden="true"></span>
            <p class="form-hint">${t('extensions.pantry-scan.lookupProgress')}</p>
          </div>
          <div class="barcode-scan__stage" data-scan-stage="form" hidden>
            <p class="barcode-scan__form-hint form-hint" hidden>${t('extensions.pantry-scan.notFound')}</p>
            <div class="form-group">
              <label class="form-label" for="pantry-name">${t('common.nameLabel')}${foreign(REQUIRED_MARK)}</label>
              <input id="pantry-name" class="form-input" type="text" required
                     placeholder="${t('pantry.namePlaceholder')}">
            </div>
            <div class="form-pair">
              <div class="form-group">
                <label class="form-label" for="pantry-quantity">${t('pantry.quantityLabel')}</label>
                <input id="pantry-quantity" class="form-input" type="number" min="0" step="any" inputmode="decimal">
              </div>
              <div class="form-group">
                <label class="form-label" for="pantry-unit">${t('pantry.unitLabel')}</label>
                <select id="pantry-unit" class="form-input">${unitOptions}</select>
              </div>
            </div>
            <div class="form-pair">
              <div class="form-group">
                <label class="form-label" for="pantry-location">${t('pantry.locationLabel')}</label>
                <select id="pantry-location" class="form-input"><option value="">${t('pantry.unlocated')}</option>${locationOptions}</select>
              </div>
              <div class="form-group">
                <label class="form-label" for="pantry-category">${t('pantry.categoryLabel')}</label>
                <select id="pantry-category" class="form-input">${categoryOptions}</select>
              </div>
            </div>
            <div class="form-group">
              <label class="form-label" for="pantry-expires">${t('pantry.expiresLabel')}</label>
              <yuvomi-datepicker id="pantry-expires" type="date" value=""></yuvomi-datepicker>
              <p class="form-hint">${t('pantry.expiresHint')}</p>
            </div>
          </div>
          <div class="modal-panel__footer modal-panel__footer--plain" id="pantry-scan-footer"></div>
        </div>`);

      videoEl = body.querySelector<HTMLVideoElement>('.barcode-scan__video');
      scanStage = body.querySelector<HTMLElement>('[data-scan-stage="scan"]');
      progressStage = body.querySelector<HTMLElement>('[data-scan-stage="progress"]');
      formStage = body.querySelector<HTMLElement>('[data-scan-stage="form"]');
      footerEl = body.querySelector<HTMLElement>('#pantry-scan-footer');
      cameraBox = body.querySelector<HTMLElement>('#pantry-scan-camera');
      fallbackBox = body.querySelector<HTMLElement>('#pantry-scan-fallback');
      torchBtn = body.querySelector<HTMLButtonElement>('#pantry-scan-torch');
      flipBtn = body.querySelector<HTMLButtonElement>('#pantry-scan-flip');
      diagBtn = body.querySelector<HTMLButtonElement>('#pantry-scan-diag');
      diagCanvas = body.querySelector<HTMLCanvasElement>('#pantry-scan-diag-canvas');
      diagStats = body.querySelector<HTMLElement>('#pantry-scan-diag-stats');
      diagSettings = body.querySelector<HTMLElement>('#pantry-scan-diag-settings');
      dumpBtn = body.querySelector<HTMLButtonElement>('#pantry-scan-dump');

      setStage('scan');

      // The manual entry: type the code in and look it up - the same path
      // as the scan.
      body.querySelector('#pantry-scan-manual-lookup')?.addEventListener('click', () => {
        const input = body.querySelector<HTMLInputElement>('#pantry-scan-code');
        void handleCode(input?.value || '', 'manual');
      });
      body.querySelector('#pantry-scan-code')?.addEventListener('keydown', (event) => {
        if ((event as KeyboardEvent).key === 'Enter') {
          const input = body.querySelector<HTMLInputElement>('#pantry-scan-code');
          void handleCode(input?.value || '', 'manual');
        }
      });

      // The escape hatch: even with the camera running the decoder may never
      // fire - the manual entry is the same path as the scan. The tap primes
      // the audio context too: the next hit beeps.
      body.querySelector('#pantry-scan-manual-entry')?.addEventListener('click', () => {
        primeAudio();
        showFallback(t('extensions.pantry-scan.manualFallback'));
      });

      // The field panel: the frame the decoder draws, the track's settings
      // and the tick counters - a kiosk cannot open a console.
      diagBtn?.addEventListener('click', () => toggleDiagnostics());
      dumpBtn?.addEventListener('click', () => void dumpCurrentFrame());

      // The "Add" button is only created in setStage('form') - the footer is
      // rebuilt per stage. Delegated once on the durable footerEl here
      // (replaceChildren does not throw the listener away), not wired during
      // the mount, where the button is not there yet.
      footerEl?.addEventListener('click', (event) => {
        const hit = (event.target as HTMLElement | null)?.closest?.('#pantry-scan-save');
        if (hit) void saveScan(footerEl!.parentElement ?? document.body);
      });

      // The camera runs as soon as the markup is in the document.
      if (videoEl) {
        void startScan(videoEl, (code) => void handleCode(code), lifecycle.signal, facing, () => showFallback(t('extensions.pantry-scan.manualFallback'), t('extensions.pantry-scan.hriHint')), diag).then((scanned) => {
          session = scanned;
          if (scanned.hasTorch && torchBtn && stage === 'scan') {
            torchBtn.hidden = false;
            let on = false;
            torchBtn.addEventListener('click', () => {
              on = !on;
              scanned.setTorch(on);
              const icon = torchBtn!.querySelector('svg, i');
              if (icon) icon.replaceWith(Object.assign(document.createElement('i'), { dataset: { lucide: on ? 'flashlight-off' : 'flashlight' } }));
              if (window.lucide) window.lucide.createIcons({ el: torchBtn! });
            });
          }
          // The flip button: visible once running - it switches the facing,
          // not the track's equipment.
          if (flipBtn && stage === 'scan') {
            flipBtn.hidden = false;
            flipBtn.addEventListener('click', () => void flipCamera());
          }
          // The field panel: visible once running - the frame, the settings
          // and the counters, the console the kiosk cannot open.
          if (diagBtn && stage === 'scan') {
            diagBtn.hidden = false;
          }
        }).catch(() => {
          // No camera (denied, none, busy): manual entry.
          showFallback(t('extensions.pantry-scan.cameraError'));
        });
      }
    },
    onClose: () => {
      dialogOpen = false;
      session?.stop();
      session = null;
      if (diagTimer) { clearTimeout(diagTimer); diagTimer = undefined; }
      // The last flush: whatever the session buffered, the disk keeps it.
      diag.flush('close');
    },
  });
}