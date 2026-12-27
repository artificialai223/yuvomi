/**
 * Modul: Vorrat - Aus Barcode anlegen
 * Zweck: Der "Aus Barcode"-Weg der Werkzeugleiste: Kamera-Scan-Dialog,
 *        Nachschlag im Open Food Facts, Vorbelegung uebers Namens-Templat und
 *        Anlegen im Vorrat. Der Dialog ist abgestuft - Scan, Nachschlag,
 *        Bestaetigungsformular - in EINEM openModal, drei Stufen.
 * Abhaengigkeiten: /api.js, /i18n.js, @zxing/library (dynamischer Import,
 *        eigener Chunk - Safety net, wenn der native Detector nie feuert)
 *
 * Part of the pantry page; the entry and the order of the layers: pantry/index.ts.
 *
 * DECODER: erst der native BarcodeDetector (Android Chrome, Safari 17+), dann
 * der gebuendelte zxing-Fallback fuer 1D-Codes - auf demselben Stream, den
 * die Kamera haelt. Fehlt der native Detector, laeuft zxing von Anfang an;
 * feuert er nie (WebKit-Detektoren dekodieren 1D sporadisch bis nie),
 * uebernimmt er nach ~3s leeren Frames. Beide laufen mit ~250ms Takt; ein
 * 5s Duplicate-Guard verhindert, dass derselbe Code nach dem Zuruecklegen
 * sofort erneut ausloest.
 *
 * KAMERA: geoeffnet wird mit der im sync_config gespeicherten Ausrichtung
 * (`pantry_scan_facing`, Default `environment` = zurueck). Der Flip-Knopf am
 * Kasten startet den Stream mit der anderen Ausrichtung neu und schickt sie
 * per PUT /pantry/scan-settings - gespeichert werden darf sie nur als Admin,
 * ein Member flippt fuer die laufende Sitzung.
 *
 * NAMENSTEMPLAT: kommt von GET /pantry/scan-settings (die Modul-Einstellungen
 * unter Settings > Modules) und befuellt NUR das Namensfeld - editing bleibt.
 * Leere Template-Teile lassen ihr Trennzeichen fallen: "{brand} - {item}" ohne
 * Marke wird zu "{item}", nicht zu " - {item}".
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

// Die Feldliste der Produktantwort steht serverseitig in
// server/routes/pantry-scan-lookup.js - der Proxy baut die URL. Hier bleibt
// das Interface, das den Antwort-Teilen folgt, die der Vorrat liest.
const OFF_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 Tage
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
 * Der Artikel hinter einem Code: zuerst der 30-Tage-Cache im localStorage,
 * dann der Server-Proxy `/api/v1/pantry/scan-lookup` - world.openfoodfacts.org
 * liegt hinter dem CSP `connect-src 'self'`, ein direkter Abruf aus der Seite
 * ware daran zerschossen (`lc` fuer den lokalen Namen). Ein `status: 0` oder
 * ein Fehler ist KEIN Wurf: null heisst "manuell ausfuellen".
 */
async function lookupProduct(code: string): Promise<OffProduct | null> {
  const cacheKey = `yuvomi.off.${code}`;
  try {
    const cached = JSON.parse(localStorage.getItem(cacheKey) || 'null');
    if (cached && typeof cached.ts === 'number' && Date.now() - cached.ts < OFF_CACHE_TTL_MS && cached.product) {
      return cached.product as OffProduct;
    }
  } catch { /* ein kaputter Cache-Eintrag ist der naechste Aufruf */ }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OFF_TIMEOUT_MS);
  try {
    const lang = getLocale();
    const url = `/api/v1/pantry/scan-lookup/${encodeURIComponent(code)}?lc=${encodeURIComponent(lang)}`;
    const response = await fetch(url, { signal: controller.signal });
    const data = await response.json() as { status?: number; product?: OffProduct };
    const product = data?.status === 1 && data.product ? data.product : null;
    if (product) {
      try { localStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), product })); } catch { /* Voll */ }
    }
    return product;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// --------------------------------------------------------
// Namens-Templat
// --------------------------------------------------------

const TEMPLATE_VARS = ['brand', 'item', 'quantity', 'category'] as const;
const DEFAULT_TEMPLATE = '{brand} - {item}';
const TEMPLATE_RE = /\{(brand|item|quantity|category)\}/g;
/** Ein Literal, das nur aus Trennzeichen besteht - darf fallen, wenn ein Teil leer faellt. */
const SEPARATOR_RE = /^[\s]*[-–—:,/|·+]+[\s]*$/;

interface TemplateVars { brand: string; item: string; quantity: string; category: string }

/**
 * Setzt die Variablen ein. Faellt eine Variable leer weg, faellt auch das
 * Trennzeichen neben ihr weg (" - " zwischen zwei Variablen), und was uebrig
 * bleibt wird von Leerzeichen befreit - "{brand} - {item}" ohne Marke lautet
 * "Nudeln", nicht " - Nudeln".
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
// Kamera-Ausrichtung
// --------------------------------------------------------

/** Die Rueck- (`environment`) oder die Front-Kamera (`user`) des Geraets. */
export type ScanFacing = 'environment' | 'user';

interface ScanSettings { template: string; facing: ScanFacing }

/**
 * Vorlage UND Ausrichtung aus einem GET. Ein Fehler laesst beim Default
 * stehen - die Kamera ohne gespeicherte Auswahl ist der Regelfall, nicht der
 * Fehlerfall.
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
// Produkt -> Formular-Werte
// --------------------------------------------------------

/**
 * Die Mengenangabe des Produkts ("500 g", "1.5 L") in Menge + Vorrats-Einheit.
 * Passt der Einheits-Text nicht zu einer Vorratseinheit, bleibt beim Default
 * (1 / Stueck) - die Angabe steht im Template bzw. im Formular zur Wahl.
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
 * Die Kategorie des Produkts: die letzten Segmente seiner OFF-Tags gegen die
 * Kategorien des Haushalts. Trifft nichts, gilt die Default-Kategorie.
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
// Ton
// --------------------------------------------------------

/**
 * Der Piep beim Treffer. Ein WebAudio-Oszillator statt navigator.vibrate:
 * iOS Safari kannt es nicht, und der Kontext darf erst nach einer Geste
 * laufen - angelegt wird er beim Oeffnen des Dialogs (ein Knopf Tipp).
 * Verloren die Geste den Weg zum Kontext - das Dynamic-Import des Moduls
 * oder eine Kiosk-WebView koennen sie kosten -, startet er suspended:
 * beep() ruft dann resume() und laesst den Ton feuern, sobald der Kontext
 * laeuft. Die Knopfe im Dialog (Flip, manuelle Eingabe) primen bei jedem
 * Tipp noch einmal, damit ein spaeter unterbrochener Kontext wieder weg
 * ist, bevor ein Treffer kommt.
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
    if (!audioContext) primeAudio(); // fehlt der Kontext ganz: anlegen (Geste her)
    const ctx = audioContext;
    if (!ctx) return;
    if (ctx.state === 'running') {
      playTone(ctx);
      return;
    }
    // Suspended (Kiosk, verlorene Geste): resume und Ton, sobald der Kontext
    // laeuft. Der allererste Ton koennte so einen Takt spaeter kommen - der
    // naechste auf jeden Fall, und resume bleibt bis dahin haendig.
    void ctx.resume().then(() => { if (ctx.state === 'running') playTone(ctx); }).catch(() => undefined);
  } catch { /* still */ }
}

// --------------------------------------------------------
// Kamera
// --------------------------------------------------------

const DECODE_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'itf', 'code_39'];

/** Leere native Frames (~3s bei 250ms Takt), bis zxing das Uebernehmen
 *  uebernimmt - Safety net fuer Detector, die 1D-Codes nie finden. */
const NATIVE_EMPTY_LIMIT = 12;

/** Die Constraints fuer eine Ausrichtung - nur das facingMode wechselt. */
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
 * Kamera + Decoder: erst der native BarcodeDetector, sonst zxing. Der
 * Rueckgabewert stoppt beides - der Stream und der Decoder-Lauf - und darf
 * mehrmals laufen (Zurueck zum Scan).
 */
async function startScan(
  video: HTMLVideoElement,
  onCode: (code: string) => void,
  signal: AbortSignal,
  facing: ScanFacing = 'environment',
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

  // lib.dom kennt torch weder im Capabilities- noch im Constraint-Set: die
  // Auslesen laufen ueber Casts an der Aufrufstelle, nicht ueber die
  // Schnittmenge am Track (ueberschlagert die Signatur nur).
  const track = stream.getVideoTracks()[0] as MediaStreamTrack & {
    getCapabilities?: () => MediaTrackCapabilities;
    applyConstraints?: (c: MediaTrackConstraints) => Promise<void>;
  };
  const hasTorch = Boolean((track.getCapabilities?.() as (MediaTrackCapabilities & { torch?: boolean }) | undefined)?.torch);

  let stopped = false;
  let detectorTimer: ReturnType<typeof setTimeout> | undefined;
  let zxingReset: (() => void) | null = null;
  let zxingStarted = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (detectorTimer) clearTimeout(detectorTimer);
    zxingReset?.();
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

  // Der Fallback-Decoder: zxing 1D auf dem Stream, den wir schon halten
  // (decodeFromStream - kein zweites getUserMedia). Der dynamische Import
  // haelt das Paket aus dem Haupt-Chunk (vendor-policy zaehlt den
  // Modulgraphen, nicht dependencies).
  const runZxing = async (): Promise<void> => {
    if (zxingStarted || stopped || signal.aborted) return;
    zxingStarted = true;
    const { BrowserMultiFormatReader } = await import('@zxing/library');
    if (stopped || signal.aborted) return;
    const reader = new BrowserMultiFormatReader(undefined, 250);
    zxingReset = () => reader.reset();
    void reader.decodeFromStream(stream, video, (result) => {
      if (result && !stopped && !signal.aborted) onCode(result.getText());
    }).catch(() => undefined);
  };

  if (typeof BarcodeDetector !== 'undefined') {
    // Safety net: WebKit (Safari 17+) hat einen BarcodeDetector, dekodiert
    // 1D-Codes aber sporadisch bis nie - ein Detector, der nie feuert, ist
    // nicht von "noch nicht ausgerichtet" zu unterscheiden. Nach
    // NATIVE_EMPTY_LIMIT leeren Frames uebernimmt zxing fuer den Rest der
    // Session; ein frueher Wechsel ist harmlos, er dekodiert EAN-13 ohnehin.
    const detector = new BarcodeDetector({ formats: DECODE_FORMATS });
    let emptyFrames = 0;
    const tick = async () => {
      if (stopped || signal.aborted || zxingStarted) return;
      try {
        const codes = await detector.detect(video);
        if (codes.length > 0) {
          onCode(codes[0].rawValue);
        } else {
          emptyFrames += 1;
          if (emptyFrames >= NATIVE_EMPTY_LIMIT) {
            void runZxing().catch(() => undefined);
            return;
          }
        }
      } catch { /* ein leerer Frame ist kein Fehler */ }
      if (!stopped && !signal.aborted) detectorTimer = setTimeout(tick, 250);
    };
    void tick();
  } else {
    // Kein nativer Detector: zxing direkt. Eine Ablehnung propagiert in den
    // mount-Aufruf - dort zeigt showFallback die manuelle Eingabe.
    await runZxing();
  }

  return { stop, setTorch, hasTorch };
}

// --------------------------------------------------------
// Der Dialog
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
  // Der Dialog ist offen, bis onClose laeuft. handleCode darf das NICHT aus
  // formStage.hidden schliessen: setStage('progress') verbirgt das Formular
  // selbst, also waere die Frage nach der Antwort des Lookups immer "zu".
  let dialogOpen = true;

  // --- Die Elemente, die der Stage-Wechsel und der Speicher brauchen --------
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

  /** Der gemeinsame Weg vom Code zum Formular - Scan wie manuelle Eingabe. */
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
    if (!formStage || !dialogOpen) return; // der Dialog ist schon zu
    fillForm();
    setStage('form');
  }

  /**
   * Der Flip-Knopf am Kasten: der Stream mit der anderen Ausrichtung neu.
   * Gespeichert per PUT - nur der Admin darf schreiben (requireAdmin), ein
   * Member flippt fuer die laufende Sitzung und der PUT stillschweigend
   * verpufft am Gate. Der Flip ist nie der Fehlerfall: faellt der neue Stream
   * aus, bleibt die manuelle Eingabe.
   */
  async function flipCamera(): Promise<void> {
    if (!videoEl || stage !== 'scan') return;
    primeAudio(); // ein Tipp auf den Flip-Knopf ist eine Geste - Kontext mitnehmen
    facing = facing === 'environment' ? 'user' : 'environment';
    const flipSignal = new AbortController();
    session?.stop();
    session = null;
    try {
      const scanned = await startScan(videoEl, (code) => void handleCode(code), flipSignal.signal, facing);
      if (!dialogOpen) { scanned.stop(); return; } // der Dialog ist schon zu
      session = scanned;
      if (scanned.hasTorch && torchBtn) torchBtn.hidden = false;
      else if (torchBtn) torchBtn.hidden = true;
    } catch {
      showFallback(t('extensions.pantry-scan.cameraError'));
    }
    if (flipBtn) flipBtn.setAttribute('aria-pressed', facing === 'user' ? 'true' : 'false');
    // Optimistisch: die neue Ausrichtung gilt ab hier auch lokal; der PUT
    // haelt sie fest, wo der Nutzer Admin ist.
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
      // Nur diesen Dialog schliessen, nicht einen, der waehrend der Anfrage
      // aufgegangen ist (#1997) - wie saveItem() in dialogs/item.ts.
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

      // Die manuelle Eingabe: Code eintippen und nachschlagen - derselbe Weg
      // wie der Scan.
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

      // Escape-Klappe: auch mit laufender Kamera kann der Decoder nie
      // feuern - die manuelle Eingabe ist derselbe Weg wie der Scan. Der
      // Tipp primen den Audio-Kontext mit: der naechste Treffer piept.
      body.querySelector('#pantry-scan-manual-entry')?.addEventListener('click', () => {
        primeAudio();
        showFallback(t('extensions.pantry-scan.manualFallback'));
      });

      // Der "Hinzufuegen"-Knopf entsteht erst in setStage('form') - der
      // Footer wird pro Stufe neu gebaut. Einmal hier am dauerhaften
      // footerEl delegiert (replaceChildren wirft den Listener nicht weg),
      // nicht waehrend des Mounts verdrahtet, wo der Knopf noch nicht da ist.
      footerEl?.addEventListener('click', (event) => {
        const hit = (event.target as HTMLElement | null)?.closest?.('#pantry-scan-save');
        if (hit) void saveScan(footerEl!.parentElement ?? document.body);
      });

      // Die Kamera laeuft, sobald der Koloer im Dokument steht.
      if (videoEl) {
        void startScan(videoEl, (code) => void handleCode(code), lifecycle.signal, facing).then((scanned) => {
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
          // Der Flip-Knopf: sichtbar, sobald laeuft - er wechselt die
          // Ausrichtung, nicht die Ausstattung des Tracks.
          if (flipBtn && stage === 'scan') {
            flipBtn.hidden = false;
            flipBtn.addEventListener('click', () => void flipCamera());
          }
        }).catch(() => {
          // Keine Kamera (Verweigerung, kein Geraet, beleg): manuelle Eingabe.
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

// --------------------------------------------------------
// Der Typ fuer den nativen BarcodeDetector (lib.dom kennt ihn nicht ueberall)
// --------------------------------------------------------

interface BarcodeDetectorDict {
  formats?: string[];
}
declare class BarcodeDetector {
  constructor(options?: BarcodeDetectorDict);
  detect(image: CanvasImageSource): Promise<Array<{ rawValue: string }>>;
}