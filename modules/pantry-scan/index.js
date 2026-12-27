/**
 * Module: Pantry Barcode Scan - page entry
 * Purpose: The module carries NO page of its own (menu.show is false): the
 *          scan lives in the pantry toolbar, the settings in the household
 *          sheet under Settings > Modules. This entry exists because the
 *          manifest promises one - the route /m/pantry-scan stays addressable
 *          and lands here instead of on an error.
 * Dependencies: /i18n.js, /utils/html.js
 */

import { t } from '/i18n.js';
import { esc } from '/utils/html.js';

export async function render(container) {
  container.replaceChildren();
  const page = document.createElement('div');
  page.className = 'pantry-scan-module-page app-page app-page--reading';
  page.insertAdjacentHTML('beforeend', `
    <h1 class="app-page__title">${esc(t('extensions.pantry-scan.moduleTitle'))}</h1>
    <p class="form-hint">${esc(t('extensions.pantry-scan.moduleHint'))}</p>`);
  container.append(page);
}