/**
 * Module: Pantry - add from barcode
 * Purpose: the toolbar's "Add from Barcode" path: the camera scan dialog, the
 *          Open Food Facts lookup, the prefill built from the name template
 *          and the item created in the pantry. The dialog is staged - scan,
 *          lookup, confirm form - in ONE openModal, three stages.
 * Dependencies: /api.js, /i18n.js, @zxing/library (dynamic import, own chunk -
 *        the decoder: it scans the camera frames itself)
 *
 * Part of the pantry page; the entry and the order of the layers: pantry/index.ts.
 *
 * DECODER: one engine on every platform - zxing. Every 250ms the current
 * video frame goes through zxing's own canvas pipeline to the MultiFormat
 * reader: every 1D and 2D format zxing knows, no platform detector in the
 * way - a native BarcodeDetector is only as good as its platform's 1D
 * support, and the wall iPad's never fired. A frame without a finding is
 * no error; a camera that never delivers pixels (~3s) or a decoder that
 * cannot start reports via onDecoderDown - the dialog then shows the
 * manual entry. A code fires only after it appeared in three frames: a
 * single frame's reading is a guess (glare, a reflection, a half-seen
 * stripe), the same code across frames is a barcode, and a code that
 * stops appearing is forgotten. A 5s duplicate guard keeps the same code
 * from firing again right after being put down.
 *
 * FOCUS: the stream asks the camera for continuous autofocus, and a first
 * sighting points the focus at the centre of the frame - field reports:
 * the wall camera hunted focus at arm's length, the phone refocused on
 * the background while the barcode sat centre-frame. Both are
 * best-effort: a camera without the extended constraints keeps its focus.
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
// Camera
// --------------------------------------------------------

/** The scan cadence: one frame every 250ms. The decode is synchronous, the
 *  timer queues the next frame behind the previous one. */
const SCAN_TICK_MS = 250;

/** Frames in a row without readable pixels (~3s) before the decoder is
 *  declared down - a camera that never delivers must not scan in silence. */
const FRAME_GIVE_UP = 12;

/** Frames the same code must appear in before it fireS (~0.75s of holding
 *  the barcode): one frame's reading is a guess - glare, a reflection, a
 *  half-seen stripe - the same code across frames is a barcode. */
const CONFIRM_HITS = 3;

/** A code that stops appearing is forgotten after this long, so one stale
 *  sighting cannot ride along into the next scan. */
const CANDIDATE_EXPIRY_MS = 2000;

/** The constraints for one facing - only the facingMode changes. */
function cameraConstraints(facing: ScanFacing): MediaTrackConstraints {
  return {
    facingMode: { ideal: facing },
    width: { ideal: 1280 },
    height: { ideal: 720 },
  };
}

interface ScanSession {
  stop: () => void;
  setTorch: (on: boolean) => void;
  hasTorch: boolean;
}

/**
 * Camera + decoder: zxing on the frames drawn from the stream. The return
 * value stops both - the stream and the scan loop - and may run more than
 * once (back to the scan).
 */
async function startScan(
  video: HTMLVideoElement,
  onCode: (code: string) => void,
  signal: AbortSignal,
  facing: ScanFacing = 'environment',
  onDecoderDown?: () => void,
): Promise<ScanSession> {
  const constraints = cameraConstraints(facing);
  const stream = await navigator.mediaDevices.getUserMedia({ video: constraints, audio: false });
  if (signal.aborted) {
    stream.getTracks().forEach((track) => track.stop());
    throw new DOMException('aborted', 'AbortError');
  }
  video.srcObject = stream;
  video.muted = true;
  await video.play().catch(() => undefined);

  // lib.dom knows torch neither in the capabilities nor the constraint set:
  // the reads go through casts at the call site, not through the intersection
  // on the track (only shadows the signature).
  const track = stream.getVideoTracks()[0] as MediaStreamTrack & {
    getCapabilities?: () => MediaTrackCapabilities;
    applyConstraints?: (c: MediaTrackConstraints) => Promise<void>;
  };
  const hasTorch = Boolean((track.getCapabilities?.() as (MediaTrackCapabilities & { torch?: boolean }) | undefined)?.torch);

  let stopped = false;
  let scanTimer: ReturnType<typeof setTimeout> | undefined;

  // lib.dom knows focusMode and pointsOfInterest neither - the same cast
  // pattern as torch. Continuous focus from the first frame, and the nudge
  // aims the focus at the centre of the frame when a code is first seen:
  // field reports - the wall camera hunted focus at arm's length, the
  // phone refocused on the background while the barcode sat centre-frame.
  // Both are best-effort: a camera without the extended constraints keeps
  // its focus, a rejected constraint keeps the scan running.
  const focusCaps = track.getCapabilities?.() as (MediaTrackCapabilities & { focusMode?: string[]; pointsOfInterest?: boolean }) | undefined;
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

  // The decoder: zxing on the stream's frames - one engine on every platform,
  // every format zxing knows. Each tick hands the video element to zxing's
  // own canvas pipeline (BrowserCodeReader.decode: the frame drawn at video
  // size, HybridBinarizer, a GlobalHistogram retry on the empty frames); the
  // dynamic import keeps the package out of the main chunk (vendor-policy
  // counts the module graph, not dependencies). When the import itself fails
  // the stream stays open - the report goes the same way as a dead camera:
  // onDecoderDown, the dialog shows the manual entry.
  const startDecoder = async (): Promise<void> => {
    let zxing: typeof import('@zxing/library');
    try {
      zxing = await import('@zxing/library');
    } catch {
      if (!stopped && !signal.aborted) onDecoderDown?.();
      return;
    }
    if (stopped || signal.aborted) return;
    const reader = new zxing.BrowserMultiFormatReader();
    let blankFrames = 0;
    let reportedDown = false;
    const noteBlankFrame = (): void => {
      blankFrames += 1;
      if (blankFrames >= FRAME_GIVE_UP && !reportedDown) {
        reportedDown = true;
        onDecoderDown?.();
      }
    };
    // Multi-frame confirmation: one frame's reading is a guess - glare, a
    // reflection, a half-seen stripe - and the guess is what filled the
    // blank-form lookups. The same code across CONFIRM_HITS frames is a
    // barcode and fires; a code that stops appearing expires, so a stale
    // one-off sighting cannot ride along into the next scan.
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
        onCode(code);
      }
    };
    const tick = (): void => {
      if (stopped || signal.aborted) return;
      scanTimer = setTimeout(tick, SCAN_TICK_MS);
      // readyState >= 2 (HAVE_CURRENT_DATA) and both dimensions are the two
      // conditions for a real frame - everything before that draws nothing.
      if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        noteBlankFrame();
        return;
      }
      try {
        const code = reader.decode(video)?.getText();
        if (code) noteSighting(code);
      } catch (error) {
        // NotFoundException is the everyday case: this frame has no barcode.
        // Anything else (a frame the reader rejects, a dead canvas) counts
        // toward the give-up, the same as frames without pixels.
        if (!(error instanceof zxing.NotFoundException)) noteBlankFrame();
      }
    };
    tick();
  };
  void startDecoder();

  return { stop, setTorch, hasTorch };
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

  function showFallback(message: string): void {
    if (cameraBox) cameraBox.hidden = true;
    if (flipBtn) flipBtn.hidden = true;
    if (torchBtn) torchBtn.hidden = true;
    if (!fallbackBox) return;
    fallbackBox.hidden = false;
    const text = fallbackBox.querySelector('.barcode-scan__fallback-text');
    if (text) text.textContent = message;
    const input = fallbackBox.querySelector<HTMLInputElement>('#pantry-scan-code');
    if (input) {
      input.value = foundCode;
      requestAnimationFrame(() => input.focus());
    }
  }

  /** The shared path from code to form - scan and manual entry alike. */
  async function handleCode(raw: string): Promise<void> {
    const code = String(raw || '').trim();
    if (!code) return;
    if (code === lastCode && Date.now() - lastCodeAt < DUPLICATE_GUARD_MS) return;
    lastCode = code;
    lastCodeAt = Date.now();
    foundCode = code;
    beep();
    session?.stop();
    session = null;
    setStage('progress');
    foundProduct = await lookupProduct(code);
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
    const flipSignal = new AbortController();
    session?.stop();
    session = null;
    try {
      const scanned = await startScan(videoEl, (code) => void handleCode(code), flipSignal.signal, facing, () => showFallback(t('extensions.pantry-scan.manualFallback')));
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
            </div>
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

      setStage('scan');

      // The manual entry: type the code in and look it up - the same path
      // as the scan.
      body.querySelector('#pantry-scan-manual-lookup')?.addEventListener('click', () => {
        const input = body.querySelector<HTMLInputElement>('#pantry-scan-code');
        void handleCode(input?.value || '');
      });
      body.querySelector('#pantry-scan-code')?.addEventListener('keydown', (event) => {
        if ((event as KeyboardEvent).key === 'Enter') {
          const input = body.querySelector<HTMLInputElement>('#pantry-scan-code');
          void handleCode(input?.value || '');
        }
      });

      // The escape hatch: even with the camera running the decoder may never
      // fire - the manual entry is the same path as the scan. The tap primes
      // the audio context too: the next hit beeps.
      body.querySelector('#pantry-scan-manual-entry')?.addEventListener('click', () => {
        primeAudio();
        showFallback(t('extensions.pantry-scan.manualFallback'));
      });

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
        void startScan(videoEl, (code) => void handleCode(code), lifecycle.signal, facing, () => showFallback(t('extensions.pantry-scan.manualFallback'))).then((scanned) => {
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
    },
  });
}