/**
 * Module: Pantry Barcode Scan - household settings sheet
 * Purpose: The naming template of the scan modal (Settings > Modules >
 *          Pantry Barcode Scan). The template prefills the NAME field only -
 *          the confirm form keeps it editable. Variables {brand}, {item},
 *          {quantity} and {category} go in as insert chips; a live example
 *          shows what the template produces. An empty part drops its
 *          separator: "{brand} - {item}" without a brand becomes "{item}".
 *          Stored in the core sync_config via /api/v1/pantry/scan-settings.
 * Dependencies: /api.js, /i18n.js, /utils/html.js
 */

import { api } from '/api.js';
import { t } from '/i18n.js';
import { esc } from '/utils/html.js';

const DEFAULT_TEMPLATE = '{brand} - {item}';
const TEMPLATE_VARS = ['brand', 'item', 'quantity', 'category'];
const TEMPLATE_RE = /\{(brand|item|quantity|category)\}/g;
const SEPARATOR_RE = /^[\s]*[-–—:,/|·+]+[\s]*$/;

/**
 * Dieselbe Engine wie public/pages/pantry/barcode-scan.ts - ein Drittmodul
 * kennt nur die drei Facaden und kann sie nicht teilen; die Funktion ist
 * klein genug, dass die Zweiheit billiger ist als ein vierter Facadenpfad.
 */
function applyTemplate(template, vars) {
  const tokens = [];
  let last = 0;
  let match;
  TEMPLATE_RE.lastIndex = 0;
  while ((match = TEMPLATE_RE.exec(template)) !== null) {
    if (match.index > last) tokens.push({ kind: 'text', text: template.slice(last, match.index) });
    tokens.push({ kind: 'var', text: match[1] });
    last = match.index + match[0].length;
  }
  if (last < template.length) tokens.push({ kind: 'text', text: template.slice(last) });

  const parts = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const value = token.kind === 'var' ? String(vars[token.text] ?? '').trim() : token.text;
    if (token.kind === 'var' && !value) continue;
    if (token.kind === 'text') {
      const prevDropped = i > 0 && tokens[i - 1].kind === 'var' && !String(vars[tokens[i - 1].text] ?? '').trim();
      const nextDropped = i < tokens.length - 1 && tokens[i + 1].kind === 'var' && !String(vars[tokens[i + 1].text] ?? '').trim();
      if ((prevDropped || nextDropped) && SEPARATOR_RE.test(value)) continue;
    }
    parts.push(value);
  }
  return parts.join('').replace(/\s{2,}/g, ' ').trim();
}

export async function render(host, { user, query, section } = {}) {
  host.replaceChildren();

  const sampleVars = () => ({
    brand: t('extensions.pantry-scan.settings.sampleBrand'),
    item: t('extensions.pantry-scan.settings.sampleItem'),
    quantity: t('extensions.pantry-scan.settings.sampleQuantity'),
    category: t('extensions.pantry-scan.settings.sampleCategory'),
  });

  const chips = TEMPLATE_VARS.map((name) => `
    <button type="button" class="btn btn--secondary btn--sm pantry-scan-settings__chip"
            data-var="${name}" title="{${name}}">${esc(t(`extensions.pantry-scan.settings.chip.${name}`))}</button>`).join('');

  const wrap = document.createElement('div');
  wrap.className = 'settings-section pantry-scan-settings';
  wrap.insertAdjacentHTML('beforeend', `
    <h2 class="settings-section__title">${esc(t('extensions.pantry-scan.settings.title'))}</h2>
    <div class="settings-card">
      <div class="form-group">
        <label class="form-label" for="pantry-scan-template">${esc(t('extensions.pantry-scan.settings.templateLabel'))}</label>
        <input id="pantry-scan-template" class="form-input" type="text" maxlength="200"
               spellcheck="false" autocomplete="off" dir="ltr">
        <div class="pantry-scan-settings__chips" role="group" aria-label="${esc(t('extensions.pantry-scan.settings.templateLabel'))}">${chips}</div>
        <p class="form-hint">${esc(t('extensions.pantry-scan.settings.templateHint'))}</p>
      </div>
      <p class="pantry-scan-settings__preview form-hint">
        ${esc(t('extensions.pantry-scan.settings.previewLabel'))}: <strong data-preview></strong>
      </p>
      <div class="pantry-scan-settings__actions">
        <button type="button" class="btn btn--primary" data-save>${esc(t('extensions.pantry-scan.settings.save'))}</button>
        <span class="form-hint pantry-scan-settings__status" role="status" data-status></span>
      </div>
    </div>`);
  host.append(wrap);

  const input = wrap.querySelector('#pantry-scan-template');
  const preview = wrap.querySelector('[data-preview]');
  const status = wrap.querySelector('[data-status]');
  const saveBtn = wrap.querySelector('[data-save]');

  const updatePreview = () => {
    preview.textContent = applyTemplate(input.value, sampleVars());
  };

  // Die aktuelle Vorlage: der Server liefert die WIRKSAME zurueck (leer
  // gelesen zurueck = Default), ein Fehler laesst beim Default stehen.
  try {
    const res = await api.get('/pantry/scan-settings');
    input.value = String(res.data?.template || '').trim() || DEFAULT_TEMPLATE;
  } catch {
    input.value = DEFAULT_TEMPLATE;
  }
  updatePreview();

  input.addEventListener('input', () => {
    status.textContent = '';
    updatePreview();
  });

  // Ein Chip fuegt seine Variable an der Cursor-Stelle ein - nicht am Ende:
  // wer zwischen zwei Teilen schreibt, meint zwischen zwei Teilen.
  wrap.querySelectorAll('.pantry-scan-settings__chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const token = `{${chip.dataset.var}}`;
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      input.value = input.value.slice(0, start) + token + input.value.slice(end);
      const pos = start + token.length;
      input.setSelectionRange(pos, pos);
      input.focus();
      status.textContent = '';
      updatePreview();
    });
  });

  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    status.textContent = '';
    try {
      // LEER ist erlaubt: der Server liest "" als die Default-Vorlage und
      // gibt sie zurueck - das Feld zeigt dann, was wirklich gilt.
      const res = await api.put('/pantry/scan-settings', { template: input.value.trim() });
      input.value = String(res.data?.template || '').trim() || DEFAULT_TEMPLATE;
      status.textContent = t('extensions.pantry-scan.settings.saved');
      updatePreview();
    } catch {
      status.textContent = t('extensions.pantry-scan.settings.saveError');
    } finally {
      saveBtn.disabled = false;
    }
  });
}