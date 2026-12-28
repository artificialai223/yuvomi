/**
 * Tests: die Vorratsseite als Verhalten (Vorrat PR 3, Phase 4).
 * Modul: public/pages/pantry/ (die echte render() ueber test/pantry-harness.js)
 *
 * WARUM: Hier standen Text-Leser auf den Vorratsquelltext (pageSource('pantry')
 * in test-pantry-ux.js und Nachbarn). Sie fragten, WIE eine Stelle geschrieben
 * ist; diese Faelle fragen die gezeichnete Seite, was sie zeigt und was ein
 * Tipp tut.
 *
 * Ausfuehren: node --loader ./test/test-browser-loader.mjs --test test/test-pantry-page.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withPantry, batchRow, productRow } from './pantry-harness.js';
import { hriFrame } from './hri-frames.js';
import { settle, until } from './overview-harness/stage.js';
import { sheet, elementOf, hasState, token, at, PHONE, DESKTOP } from './css-cascade.js';

/** Zwei Chargen Milch an zwei Orten (3 l, Minimum 6) und Dosen Bohnen mit einer Charge. */
const ITEMS = [
  batchRow({ id: 1, quantity: 2, min_quantity: 6 }),
  batchRow({ id: 2, quantity: 1, min_quantity: 6, location_id: 2, expires_on: '2026-10-09' }),
  batchRow({ id: 3, name: 'Bohnen', quantity: 6, unit: 'can', category: 'Sonstiges', location_id: 2, product_id: 2, expires_on: '2027-06-01' }),
];
const PRODUCTS = [
  productRow({ id: 1, min_quantity: 6, batch_count: 2, total_quantity: 3 }),
  productRow({ id: 2, name: 'Bohnen', unit: 'can', category: 'Sonstiges', total_quantity: 6 }),
];
const FULL = { items: ITEMS, products: PRODUCTS };
/** Dazu Salz: EINE knappe Charge mit MHD, die Zeile traegt Status und Warenkorb. */
const WITH_SALT = {
  items: [...ITEMS, batchRow({ id: 4, name: 'Salz', product_id: 4, quantity: 1, min_quantity: 3, expires_on: '2026-10-09' })],
  products: [...PRODUCTS, productRow({ id: 4, name: 'Salz', min_quantity: 3, total_quantity: 1 })],
};
/** Schmal heisst: der Traeger der Zeilen misst hoechstens 26rem; 358 ist der eines 390er-Telefons. */
const NARROW = [340, 358, 416];
const WIDE = [417, 720];
/** @type {Record<string, 'write' | 'read' | 'none'>} */
const READ = { pantry: 'read', shopping: 'write', meals: 'write' };
/** @type {Record<string, 'write' | 'read' | 'none'>} */
const NO_SHOPPING = { pantry: 'write', shopping: 'read', meals: 'write' };

const MILK = '.pantry-product[data-product-key="p1"]';
/** Was die Produktzeile der Milch sagt. @param {any} page @param {string} part */
const milk = (page, part) => page.at(`${MILK} > .pantry-product__row .pantry-product__${part}`).textContent;

test('R24 E2: der Koerper traegt nur die Liste, der Anlegen-Knopf folgt ihm - keine Seitenspalte', async () => {
  await withPantry(FULL, (page) => {
    const body = page.at('.pantry-body');
    assert.deepEqual(body.children.map((/** @type {any} */ el) => el.id), ['pantry-list']);
    assert.equal(body.nextElementSibling?.id, 'fab-new-pantry-item');
  });
});

test('R20: die Vorratssuche ist ein Feld in der Zeile, ihr Schalter steht in der Kuechen-Leiste', async () => {
  await withPantry(FULL, (page) => {
    const field = page.at('.page-toolbar .pantry-search');
    for (const cls of ['page-toolbar__center', 'page-search--field']) assert.ok(field.classList.contains(cls), cls);
    assert.equal(page.container.querySelectorAll('.kitchen-tabs-bar__trailing .pantry-search-toggle').length, 1);
  });
});

test('Regel 7: die Lagerort-Verwaltung steht nur mit Schreibrecht im Kopf und oeffnet den Verwalter', async () => {
  const button = '.page-toolbar [data-action="manage-locations"]';
  await withPantry(FULL, async (page) => {
    await page.tap(button);
    assert.equal(page.opened.length, 1);
  });
  await withPantry({ ...FULL, modules: READ }, (page) => {
    assert.ok(!page.container.querySelector(button));
    assert.ok(page.container.querySelector('.pantry-search'), 'die Suche bleibt');
  });
});

test('Die Menge flektiert mit der Zahl, in der Zeile und auf dem Einkaufszettel', async () => {
  await withPantry(FULL, async (page) => {
    assert.match(page.at('.pantry-row[data-id="3"] .pantry-row__quantity').textContent, /^6 pantry\.units\.can\{"count":6\}$/);
    await page.tap('[data-filter="low"]');
    await page.tap('#bulk-pill-layer .list-bulkbar__action');
    const [, path, body] = page.bodies.at(-1) ?? [];
    assert.equal(path, '/shopping/7/import-pantry');
    assert.deepEqual(body.items, [{ pantry_product_id: 1, quantity: '3 pantry.units.l{"count":3}' }]);
  });
});

test('Die Sammel-Pille steht nur im Filter "Fast leer" und nur mit Schreibrecht im Einkauf', async () => {
  const pill = (/** @type {any} */ page) => page.doc.querySelector('#bulk-pill-layer').children.length;
  await withPantry(FULL, async (page) => {
    assert.equal(pill(page), 0, 'ohne Filter keine');
    await page.tap('[data-filter="low"]');
    assert.equal(pill(page), 1);
    await page.tap('[data-filter="all"]');
    assert.equal(pill(page), 0, 'sie geht mit dem Filter');
  });
  await withPantry({ ...FULL, modules: NO_SHOPPING }, async (page) => {
    page.doc.querySelector('#bulk-pill-layer')?.insertAdjacentHTML('beforeend', '<div>alt</div>');
    await page.tap('[data-filter="low"]');
    assert.equal(pill(page), 0, 'ohne Einkaufsrecht keine, auch eine stehende geht');
    assert.ok(page.container.querySelector(MILK), 'die Liste filtert trotzdem');
  });
});

test('#1448: im Rueckgaengig-Fenster zaehlt die Produktzeile die Charge nicht, Rueckgaengig holt sie, das Ende loescht sie', async () => {
  await withPantry(FULL, async (page) => {
    await page.tap(`${MILK} [data-action="toggle-product"]`);
    await page.swipe('.swipe-row[data-swipe-id="2"]', -120);
    assert.equal(page.undos.length, 1, 'der Wisch zum Zeilenende loescht');
    assert.deepEqual(page.collapsed.map((el) => [el.classList.contains('swipe-row'), el.dataset.swipeId]), [[true, '2']],
      'ausgeblendet wird die Buehne, nicht nur die Zeile darin');
    assert.match(milk(page, 'total'), /"quantity":"2 /);
    assert.match(milk(page, 'where'), /productBatches\{"count":1\}/);
    assert.deepEqual(page.asked.filter((a) => a.startsWith('DELETE')), [], 'der Server hoert noch nichts');

    const [{ commit, restore }] = page.undos;
    restore();
    assert.match(milk(page, 'total'), /"quantity":"3 /);
    assert.equal(page.collapsed[0].style.display, '');

    await page.swipe('.swipe-row[data-swipe-id="2"]', -120);
    await commit({ keepalive: false });
    assert.deepEqual(page.asked.filter((a) => a.startsWith('DELETE')), ['DELETE /pantry/2']);
    assert.ok(!page.container.querySelector('.pantry-row[data-id="2"]'));
    assert.match(page.at('.pantry-row[data-id="1"] .pantry-row__quantity').textContent, /^2 /, 'mit einer Charge ist die Milch wieder eine Zeile');
    assert.equal(page.door.pendingDeletes.size, 0, 'nichts bleibt vorgemerkt');
  });
});

test('#3853: redrawn in the undo window, a deleted batch stays out of the list, its counts and its places; undo brings it back', async () => {
  const items = [
    batchRow({ id: 1, product_id: 1, name: 'Rice' }), batchRow({ id: 2, product_id: 1, name: 'Rice' }),
    batchRow({ id: 3, product_id: null, name: 'Flour', location_id: 2, location_name: 'Freezer' }),
  ];
  await withPantry({ items, products: [productRow({ id: 1, name: 'Rice' })] }, async (page) => {
    const rows = () => page.container.querySelectorAll('.pantry-row').map((/** @type {any} */ row) => row.dataset.id).sort();
    assert.deepEqual(rows(), ['1', '2', '3'], 'Reichweite: three batches');
    const place = page.container.querySelectorAll('[data-filter]').map((/** @type {any} */ el) => el.dataset.filter).find((/** @type {string} */ id) => id === 'place:2');
    assert.equal(place, 'place:2', 'Reichweite: the freezer has a chip');
    await page.swipe('.swipe-row[data-swipe-id="3"]', -120);
    page.door.state.query = 'r';
    page.door.renderFilters();
    page.door.renderList();
    assert.deepEqual(rows(), ['1', '2']);
    assert.match(page.at('#pantry-live').textContent, /"count":1\}/, 'one product is found');
    assert.equal(page.container.querySelector('[data-filter="place:2"]'), null, 'nothing is left in the freezer');
    page.undos[0].restore();
    assert.deepEqual(rows(), ['1', '2', '3']);

    // One of two batches: the product row turns into the row of the batch that is left.
    await page.swipe('.swipe-row[data-swipe-id="2"]', -120);
    page.door.renderList();
    assert.deepEqual(rows(), ['1', '3']);
    page.undos[1].restore();
    assert.deepEqual(rows(), ['1', '2', '3']);
  });
});

test('#3853: the only batch of the pantry, deleted and redrawn, leaves the empty page and not "nothing found"', async () => {
  await withPantry({ items: [batchRow({ id: 3, product_id: null, name: 'Flour' })], products: [] }, async (page) => {
    await page.swipe('.swipe-row[data-swipe-id="3"]', -120);
    page.door.renderList();
    assert.equal(page.container.querySelectorAll('.pantry-row').length, 0);
    assert.ok(page.container.textContent.includes('pantry.emptyTitle'), page.container.textContent);
  });
});

test('Rueckgaengig waehrend des Ausklappens: die Zeile bleibt stehen, auch wenn das Ausklappen danach endet', async () => {
  let done = () => {};
  const collapse = /** @type {Promise<void>} */ (new Promise((resolve) => { done = resolve; }));
  await withPantry({ ...FULL, collapse }, async (page) => {
    const stage = page.at('.swipe-row[data-swipe-id="3"]');
    await page.swipe('.swipe-row[data-swipe-id="3"]', -120);
    assert.deepEqual(page.collapsed.map((el) => el === stage), [true], 'sie klappt noch aus');
    page.undos[0].restore();
    done();
    await settle();
    assert.equal(stage.style.display, '');
  });
  await withPantry(FULL, async (page) => {
    await page.swipe('.swipe-row[data-swipe-id="3"]', -120);
    assert.equal(page.at('.swipe-row[data-swipe-id="3"]').style.display, 'none', 'Gegenfall: ohne Rueckgaengig ist sie danach weg');
  });
});

test('Loeschen und Rueckgaengig sagen die Summe nicht an, ein Schritt schon', async () => {
  // Drei Chargen: auch nach dem Loeschen bleibt ein Produkt mit mehreren, dessen Summe ein Schritt ansagt.
  const third = batchRow({ id: 5, quantity: 4, min_quantity: 6 });
  await withPantry({ items: [...ITEMS, third], products: [productRow({ min_quantity: 6, batch_count: 3, total_quantity: 7 }), PRODUCTS[1]] }, async (page) => {
    const live = page.at('#pantry-live');
    await page.tap(`${MILK} [data-action="toggle-product"]`);
    live.textContent = 'vorher';
    await page.swipe('.swipe-row[data-swipe-id="2"]', -120);
    assert.match(milk(page, 'total'), /"quantity":"6 /, 'die Summe ist nachgezogen');
    assert.equal(live.textContent, 'vorher', 'Loeschen: den Satz sagt der Toast');
    page.undos[0].restore();
    assert.match(milk(page, 'total'), /"quantity":"7 /);
    assert.equal(live.textContent, 'vorher', 'Rueckgaengig');
    await page.tap('.pantry-row[data-id="1"] [data-action="increase"]');
    assert.match(live.textContent, /"quantity":"7,5 /, 'Gegenfall: der Schritt sagt die neue Summe an');
  });
});

test('Ein Tipp auf Plus laesst die Metazeile unter dem Ort-Chip stehen: ein Trenner vor der Summe, nicht zwei', async () => {
  await withPantry(FULL, async (page) => {
    await page.tap('[data-filter="place:1"]');
    const where = () => page.at('.pantry-row[data-id="1"] .pantry-row__where').textContent;
    const before = where();
    assert.match(before, /^ · pantry\.productTotal\{"quantity":"3 /);
    await page.tap('.pantry-row[data-id="1"] [data-action="increase"]');
    assert.match(where(), /^ · pantry\.productTotal\{"quantity":"3,5 /);
    assert.equal(where().split(' · ').length, before.split(' · ').length);
  });
});

test('R16: der Wisch gilt nach jedem Neuzeichnen, am Stepper nicht und bei Nur-lesen nie', async () => {
  const row = '.swipe-row[data-swipe-id="3"]';
  await withPantry(FULL, async (page) => {
    await page.swipe(row, 120);
    await page.swipe(row, -120, { from: '.pantry-row[data-id="3"] .pantry-stepper' });
    assert.equal(page.undos.length, 0, 'nicht zum Zeilenanfang, nicht vom Stepper aus');
    await page.tap('[data-filter="place:2"]');
    await page.swipe(row, -120);
    assert.equal(page.undos.length, 1, 'auch die neu gezeichnete Liste');
  });
  await withPantry({ ...FULL, modules: READ }, async (page) => {
    await page.swipe('.swipe-row--static', -120, { lift: false });
    assert.equal(page.at('.swipe-row--static .pantry-row').style.transform || '', '', 'die Karte folgt dem Finger nicht');
    assert.equal(page.undos.length, 0);
  });
  await withPantry(FULL, async (page) => {
    await page.swipe(row, -120, { lift: false });
    assert.match(page.at('.pantry-row[data-id="3"]').style.transform, /^translateX\(-/, 'Gegenfall: mit Schreibrecht folgt sie');
  });
});

test('R20: die Stepper-Zeichen haben Knopfmass, keine Inline-Marker', async () => {
  await withPantry(FULL, (page) => {
    const icons = [...page.container.querySelectorAll('.pantry-row[data-id="3"] .pantry-stepper [data-lucide]')];
    assert.deepEqual(icons.map((i) => [i.getAttribute('data-lucide'), i.classList.contains('icon-md'), i.classList.contains('icon-sm')]),
      [['minus', true, false], ['plus', true, false]]);
  });
});

test('Der Bearbeiten-Dialog: Menge und Einheit in einer Zeile, Loeschen als umrandeter Knopf mit Rueckweg', async () => {
  await withPantry(FULL, async (page) => {
    await page.tap('.pantry-row[data-id="3"] [data-action="edit"]');
    const { panel } = page.openDialog();
    const pair = panel.querySelector('#pantry-quantity')?.closest('.form-pair');
    assert.ok(pair, 'die Menge steht in der geteilten Zeile');
    assert.ok(pair.querySelector('#pantry-unit'), 'die Einheit daneben');
    const remove = panel.querySelector('#pantry-delete');
    assert.ok(remove, 'der Loeschen-Knopf steht im Dialog');
    assert.ok(remove.classList.contains('btn--danger-outline'));
    remove.click();
    assert.equal(page.undos.length, 1, 'es loescht mit Rueckgaengig');
    // Gegenprobe: zwei Spalten passen in das 364px-Sheet (Innenabstand 2x16, Luecke 12).
    const min = /minmax\((\d+(?:\.\d+)?)rem,\s*1fr\)/.exec(sheet('layout.css').value(/** @type {any} */ (pair), 'grid-template-columns', { env: PHONE }) ?? '');
    assert.ok(min, 'ein auto-fit-Raster mit rem-Untergrenze');
    assert.ok(2 * Number(min[1]) * 16 + 12 <= 332, `${min[1]}rem passt nicht zweispaltig`);
  });
  await withPantry(FULL, async (page) => {
    await page.tap('#fab-new-pantry-item');
    assert.ok(!page.openDialog().panel.querySelector('#pantry-delete'), 'beim Anlegen gibt es nichts zu loeschen');
  });
});

test('Schmale Zeile mit Status: MHD und Ort ruecken in eine eigene Zeile, nichts faellt weg', async () => {
  const state = hasState();
  const css = sheet('pantry.css');
  for (const modules of [undefined, READ]) {
    await withPantry({ ...WITH_SALT, ...(modules && { modules }) }, async (page) => {
      const dated = () => {
        const rows = [...page.container.querySelectorAll('.pantry-row')].filter((row) => row.querySelector('.pantry-row__expiry'));
        for (const width of [...NARROW, ...WIDE]) {
          for (const base of [PHONE, DESKTOP]) {
            for (const row of rows) {
              for (const el of [row.querySelector('.pantry-row__expiry'), row.querySelector('.pantry-row__where')]) {
                assert.notEqual(css.value(/** @type {any} */ (el), 'display', { env: { ...base, containers: { 'list-rows': width } }, state }), 'none', `Charge ${row.dataset.id}, ${width}px: das MHD bleibt`);
              }
            }
          }
        }
        return rows.map((row) => row.dataset.id).sort();
      };
      assert.deepEqual(dated(), ['3', '4'], 'Reichweite: mit und ohne Status');
      assert.equal(Boolean(page.at('.pantry-row[data-id="4"] .pantry-row__cart-slot').children.length), true, 'Reichweite: das Salz traegt den Warenkorb');
      await page.tap('[data-filter="place:2"]');
      assert.deepEqual(dated(), ['2', '3']);
      const get = (/** @type {string} */ sel, /** @type {string} */ prop, /** @type {any} */ env) => css.value(/** @type {any} */ (page.at(sel)), prop, { env, state });
      const withBadge = '.pantry-row[data-id="2"]';
      assert.ok(page.at(`${withBadge} .pantry-badge`), 'die Milch traegt einen Status');
      for (const width of NARROW) {
        const narrow = { ...PHONE, containers: { 'list-rows': width } };
        assert.equal(get(`${withBadge} .pantry-row__meta`, 'white-space', narrow), 'normal', `${width}px`);
        assert.equal(get(`${withBadge} .pantry-row__where`, 'display', narrow), 'block', `${width}px`);
        assert.equal(get(`${withBadge} .pantry-row__lead-sep`, 'display', narrow), 'none', `${width}px`);
        assert.notEqual(get('.pantry-row[data-id="3"] .pantry-row__lead-sep', 'display', narrow), 'none', `${width}px: ohne Status bleibt der Trenner`);
      }
      for (const width of WIDE) {
        const wide = { ...PHONE, containers: { 'list-rows': width } };
        assert.notEqual(get(`${withBadge} .pantry-row__meta`, 'white-space', wide), 'normal', `${width}px`);
        assert.notEqual(get(`${withBadge} .pantry-row__where`, 'display', wide), 'block', `${width}px: breit bleibt es eine Zeile`);
      }
    });
  }
});

test('Der Stepper ist ruhig wie die Zeilenaktion, am Finger mit dem Fingermass', async () => {
  await withPantry(FULL, (page) => {
    const btn = /** @type {any} */ (page.at('.pantry-row[data-id="3"] .pantry-stepper__btn'));
    const css = sheet('pantry.css');
    assert.equal(css.value(btn, 'background-color', { env: PHONE }), 'transparent');
    assert.equal(css.value(btn, 'border', { env: PHONE }), 'none');
    for (const side of ['width', 'height']) {
      assert.equal(css.value(btn, side, { env: PHONE }), token('--target-base'), `${side} am Finger`);
      assert.equal(css.value(btn, side, { env: at(DESKTOP, { pointer: 'coarse', hover: 'none' }) }), token('--target-base'), `${side} am Touch-Tablet`);
      assert.equal(css.value(btn, side, { env: DESKTOP }), token('--target-md'), `${side} am Zeiger`);
    }
  });
});

test('Die Aktionszone eines Produkts ohne Warenkorb nimmt keinen Platz, mit Mehr-Knopf bleibt sie', async () => {
  const empty = productRow({ id: 3, name: 'Mehl', batch_count: 0, total_quantity: 0 });
  const stocked = [batchRow({ id: 1 }), batchRow({ id: 2, location_id: 2 })];
  const setup = { items: stocked, products: [productRow({ batch_count: 2, total_quantity: 4 }), empty] };
  /** @param {any} page @param {string} key */
  const display = (page, key) => sheet('pantry.css').value(
    /** @type {any} */ (page.at(`[data-product-key="${key}"] .pantry-product__actions`)), 'display', { env: DESKTOP, state: hasState() });
  await withPantry(setup, (page) => {
    // #1448, step 5: genug Milch hat keinen Warenkorb, aber ihr Menue
    // (bearbeiten, zusammenfuehren, loeschen) haelt die Zone.
    assert.equal(page.container.querySelector('[data-product-key="p1"] .pantry-row__cart'), null);
    assert.ok(page.at('[data-product-key="p1"] .pantry-product__actions .row-action--more'));
    assert.notEqual(display(page, 'p1'), 'none');
    assert.ok(page.at('[data-product-key="p3"] .pantry-product__actions .row-action--more'));
    assert.notEqual(display(page, 'p3'), 'none');
  });
  await withPantry({ ...setup, modules: { pantry: 'read', shopping: 'write', meals: 'write' } }, (page) => {
    assert.equal(page.container.querySelector('[data-product-key="p1"] .row-action--more'), null, 'lesend: kein Menue');
    const zone = page.container.querySelector('[data-product-key="p1"] .pantry-product__actions');
    if (zone) assert.equal(display(page, 'p1'), 'none', 'lesend und genug Milch: die Zone ist leer');
  });
  await withPantry(FULL, (page) => {
    const zone = /** @type {any} */ (page.at(`${MILK} .pantry-product__actions`));
    assert.ok(zone.querySelector('.pantry-row__cart'), 'Gegenfall: die Milch ist knapp');
    assert.notEqual(sheet('pantry.css').value(zone, 'display', { env: DESKTOP, state: hasState() }), 'none');
  });
});

test('#1448: die schmale Produktzeile bricht mit Status um, ihre Summe nicht in sich', async () => {
  await withPantry(FULL, (page) => {
    const state = hasState();
    const space = (/** @type {string} */ sel, /** @type {number} */ width) => sheet('pantry.css').value(
      /** @type {any} */ (page.at(`${MILK} > .pantry-product__row ${sel}`)), 'white-space', { env: { ...PHONE, containers: { 'list-rows': width } }, state });
    assert.ok(page.at(`${MILK} > .pantry-product__row .pantry-badge`), 'die Milch traegt einen Status');
    for (const width of NARROW) {
      assert.equal(space('.pantry-row__meta', width), 'normal', `${width}px`);
      assert.equal(space('.pantry-product__total', width), 'nowrap', `${width}px`);
    }
    for (const width of WIDE) assert.notEqual(space('.pantry-row__meta', width), 'normal', `${width}px: breit bleibt es eine Zeile`);
  });
});

// pantry.css liegt in `@layer pages` und schlaegt `.row-action:hover` (layout.css, `components`)
// unabhaengig von der Spezifitaet: der Akzent des Warenkorbs braucht seinen Hover selbst.
test('Der Warenkorb nimmt unter dem Zeiger die Farbe jeder Zeilenaktion an', async () => {
  await withPantry(FULL, (page) => {
    const cart = /** @type {any} */ (page.at(`${MILK} .pantry-row__cart`));
    const color = (/** @type {string} */ file, /** @type {string[]} */ ...on) => sheet(file).value(cart, 'color', { env: DESKTOP, state: new Map([[cart, new Set(on)]]) });
    assert.ok(color('layout.css', 'hover'), 'layout.css faerbt die Zeilenaktion unter dem Zeiger');
    assert.equal(color('pantry.css', 'hover'), color('layout.css', 'hover'));
    assert.notEqual(color('pantry.css'), color('pantry.css', 'hover'), 'in Ruhe traegt er den Akzent');
  });
});

// Die Bedienzone ist so breit wie ihre KNOEPFE, nie wie ihr Inhalt: mit einem
// Mengenfeld darin blieben dem Namen bei 320px 31px (Critique-Nachlauf 2026-07-30).
test('Die Bedienzone der Vorratszeile traegt keinen Text: die Menge steht vorn in der Metazeile', async () => {
  await withPantry(FULL, async (page) => {
    await page.tap('[data-filter="place:2"]');
    const stepper = /** @type {any} */ (page.at('.pantry-row[data-id="3"] .pantry-stepper'));
    assert.deepEqual(stepper.children.map((/** @type {any} */ el) => el.dataset.action), ['decrease', 'increase']);
    assert.equal(stepper.textContent.trim(), '');
    const meta = page.at('.pantry-row[data-id="2"] .pantry-row__meta');
    assert.deepEqual(meta.children.map((/** @type {any} */ el) => el.className), ['pantry-row__quantity', 'pantry-row__badges', 'pantry-row__where'], 'der Status folgt der Menge');
    const css = sheet('pantry.css');
    for (const base of [PHONE, DESKTOP]) {
      for (const width of [...NARROW, ...WIDE]) {
        assert.ok(!['wrap', 'wrap-reverse'].includes(css.value(stepper, 'flex-wrap', { env: { ...base, containers: { 'list-rows': width } } }) ?? 'nowrap'),
          `Fenster ${base.viewport}, Traeger ${width}: der Umbruch war der Hoehentreiber der Zeile`);
      }
    }
    // Der Container, an dem die schmale Zeile misst; `.list-rows` (Einkauf, Aufgaben) traegt denselben.
    for (const rows of [/** @type {any} */ (page.at('.pantry-rows')), elementOf('<ul class="list-rows"></ul>', 'ul')]) {
      assert.equal(sheet('list-row.css').value(rows, 'container-type', { env: PHONE }), 'inline-size', rows.className);
      assert.equal(sheet('list-row.css').value(rows, 'container-name', { env: PHONE }), 'list-rows', rows.className);
    }
  });
});

test('Der Platz des Warenkorbs traegt die Breite einer Zeilenaktion, ohne Warenkorb keine', async () => {
  const low = batchRow({ id: 4, name: 'Salz', product_id: 4, quantity: 1, min_quantity: 3 });
  await withPantry({ items: [ITEMS[2], low], products: [PRODUCTS[1], productRow({ id: 4, name: 'Salz', min_quantity: 3, total_quantity: 1 })] }, (page) => {
    const slot = (/** @type {number} */ id, /** @type {string} */ prop) => {
      const el = /** @type {any} */ (page.at(`.pantry-row[data-id="${id}"] .pantry-row__cart-slot`));
      return sheet('pantry.css').value(el, prop, { env: PHONE, state: new Map(el.children.length ? [] : [[el, new Set(['empty'])]]) });
    };
    assert.ok(page.at('.pantry-row[data-id="4"] .pantry-row__cart'), 'das Salz ist knapp');
    assert.equal(slot(4, 'width'), token('--target-lg'));
    assert.equal(slot(4, 'flex-shrink'), '0');
    assert.notEqual(slot(4, 'display'), 'none');
    assert.equal(slot(3, 'display'), 'none', 'ein leerer Platz kostete 52px Textspalte');
  });
});

test('Die Filterchips sind die geteilten kleinen Chips, ihre Glyphe hat keine eigene Groesse', async () => {
  await withPantry(FULL, (page) => {
    const chips = [...page.container.querySelectorAll('[data-filter]')];
    assert.ok(chips.length >= 4, 'Reichweite: feste Chips und Orte');
    for (const chip of chips) assert.ok(chip.classList.contains('filter-chip') && chip.classList.contains('filter-chip--sm'), chip.dataset.filter);
    const icons = chips.flatMap((chip) => [...chip.querySelectorAll('[data-lucide]')]);
    assert.ok(icons.length > 0, 'Reichweite: mindestens ein Chip traegt ein Zeichen');
    for (const icon of icons) assert.ok(!icon.classList.contains('icon-sm'), icon.getAttribute('data-lucide') ?? '');
    assert.deepEqual(chips.filter((c) => c.classList.contains('filter-chip--active')).map((c) => c.dataset.filter), ['all']);
  });
});

test('#3339/9: der erste Abruf einer Seite klaert, was die vorige offen liess', async () => {
  await withPantry(FULL, async (page) => {
    const { pantryMod, unknownStock } = await import('../public/pages/pantry/state.ts');
    const { render } = await import('../public/pages/pantry/index.ts');
    unknownStock.set(3, pantryMod._pantryLoadSeq);
    await render(/** @type {any} */ (page.container), { user: { id: 1 } });
    assert.equal(unknownStock.has(3), false, 'der naechste Schritt braucht keinen eigenen Abruf');
  });
});

test('#3339/9: liest ein Schritt zuerst den Bestand, zeichnet die Liste neu und der Fokus bleibt auf dem Knopf', async () => {
  await withPantry(FULL, async (page) => {
    const { pantryMod, unknownStock } = await import('../public/pages/pantry/state.ts');
    const plus = () => page.at('.pantry-row[data-id="3"] [data-action="increase"]');
    const before = plus();
    unknownStock.set(3, pantryMod._pantryLoadSeq);
    page.door.setQuantityDebounceMsForTest(1);
    try {
      before.focus();
      await page.tap('.pantry-row[data-id="3"] [data-action="increase"]');
      await until(() => plus() !== before && !page.door.intents.has(3), 'die neu gezeichnete Liste und das Ende des Schritts');
      assert.equal(page.doc.activeElement, plus());
    } finally {
      page.door.setQuantityDebounceMsForTest(null);
    }
  });
});

/** Rows of the list from top to bottom, by batch. @param {any} page */
const rowIds = (page) => page.container.querySelectorAll('.pantry-row').map((/** @type {any} */ row) => row.dataset.id);

for (const { was, quantity } of [
  { was: 'ruecken (1 von 2)', quantity: 1 },
  { was: 'herausfallen (2 von 2)', quantity: 2 },
]) {
  test(`#3845: "Fast leer": die benutzte Zeile behaelt nach dem Lesen mitten im Schritt ihren Platz, sie wuerde sonst ${was}`, async () => {
    const items = [
      batchRow({ id: 1, product_id: 1, name: 'A', quantity, min_quantity: 2 }),
      batchRow({ id: 2, product_id: 2, name: 'B', quantity: 1, min_quantity: 2 }),
      batchRow({ id: 3, product_id: 3, name: 'C', quantity: 2, min_quantity: 2 }),
    ];
    const products = items.map((/** @type {any} */ item) => productRow({ id: item.product_id, name: item.name, min_quantity: 2, total_quantity: item.quantity }));
    await withPantry({ items, products, search: '?filter=low' }, async (page) => {
      const { pantryMod, unknownStock } = await import('../public/pages/pantry/state.ts');
      const plus = () => page.at('.pantry-row[data-id="1"] [data-action="increase"]');
      const before = rowIds(page);
      assert.equal(before.length, 3);
      const drawn = plus();
      unknownStock.set(1, pantryMod._pantryLoadSeq);
      page.door.setQuantityDebounceMsForTest(1);
      try {
        drawn.focus();
        await page.tap('.pantry-row[data-id="1"] [data-action="increase"]');
        await until(() => plus() !== drawn && !page.door.intents.has(1), 'die neu gezeichnete Liste und das Ende des Schritts');
        assert.deepEqual(rowIds(page), before, 'keine Zeile rutscht unter den Finger');
        assert.equal(page.doc.activeElement, plus());
        page.door.renderList();
        assert.notDeepEqual(rowIds(page), before, 'der naechste volle Aufbau ordnet neu');
      } finally {
        page.door.setQuantityDebounceMsForTest(null);
      }
    });
  });
}

test('#3842: aehnliche Namen: die Liste sagt es sichtbar und in der Ansage, ein genauer Treffer nicht', async () => {
  await withPantry(FULL, async (page) => {
    const search = (/** @type {string} */ query) => { page.door.state.query = query; page.door.renderList(); };
    const note = () => page.container.querySelector('#pantry-list .pantry-similar');
    const live = page.at('#pantry-live');
    search('mlch');
    assert.ok(page.container.querySelector(MILK), 'die Milch steht da');
    assert.equal(note()?.textContent, 'pantry.similarOnly');
    assert.equal(live.textContent, 'pantry.similarOnly pantry.resultCount{"count":1}');
    search('milch');
    assert.ok(page.container.querySelector(MILK));
    assert.equal(note(), null);
    assert.equal(live.textContent, 'pantry.resultCount{"count":1}');
    search('xyzq');
    assert.equal(note(), null, 'ohne Treffer sagt es der Leerzustand');
    search('');
    assert.equal(note(), null);
  });
});

test('#3842: Rueckgaengig zeigt die Charge wieder, auch wenn die Liste im Fenster neu gezeichnet wurde', async () => {
  const items = [batchRow({ id: 1, product_id: 1, name: 'Reis', notes: 'fuer Risotto' }), batchRow({ id: 2, product_id: 2, name: 'Mehl' })];
  const products = items.map((/** @type {any} */ item) => productRow({ id: item.product_id, name: item.name }));
  await withPantry({ items, products }, async (page) => {
    page.door.state.query = 'risotto';
    page.door.renderList();
    assert.deepEqual(rowIds(page), ['1'], 'ueber die Notiz gefunden');
    await page.swipe('.swipe-row[data-swipe-id="1"]', -120);
    page.door.renderList();
    assert.deepEqual(rowIds(page), [], 'im Fenster zaehlt sie nicht als Treffer');
    page.undos[0].restore();
    assert.deepEqual(rowIds(page), ['1'], 'ohne neuen Tastendruck');
  });
});

test('The scan beeps: the audio context is created on open (inside the gesture), a suspended context chases the tone', async () => {
  /** @type {any[]} */
  const tones = [];
  /** @type {any} */
  let ctx = null;
  /** @type {any} */
  class FakeAudioContext {
    constructor() {
      this.state = 'suspended';
      this.currentTime = 0;
      this.destination = { connect() {} };
      this.resumeCalls = 0;
      ctx = this;
    }
    resume() {
      this.resumeCalls += 1;
      this.state = 'running';
      return Promise.resolve();
    }
    createOscillator() {
      const osc = { type: '', frequency: { value: 0 }, connect() {}, started: false, start() { osc.started = true; }, stop() {} };
      tones.push(osc);
      return osc;
    }
    createGain() {
      return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
    }
  }
  const g = /** @type {any} */ (globalThis);
  const previous = g.AudioContext;
  g.AudioContext = FakeAudioContext;
  try {
    await withPantry(FULL, async (page) => {
      await page.tap('.page-toolbar [data-action="scan-barcode"]');
      assert.equal(page.opened.length, 1, 'the scan dialog opens');
      assert.ok(ctx, 'opening creates the audio context (inside the button\'s gesture)');
      assert.ok(ctx.resumeCalls >= 1, 'a suspended context is woken on open');
      const { panel } = page.openDialog();
      await settle(20); // no mediaDevices in the harness: startScan falls into showFallback
      // The context hangs on again (interruption after the open): resume is
      // async, the state flips only in the microtask after.
      ctx.resumeCalls = 0;
      ctx.state = 'suspended';
      ctx.resume = () => {
        ctx.resumeCalls += 1;
        return Promise.resolve().then(() => { ctx.state = 'running'; });
      };
      /** @type {any} */ (panel.querySelector('#pantry-scan-code')).value = '5449000000996';
      /** @type {any} */ (panel.querySelector('#pantry-scan-manual-lookup')).click();
      await settle(20);
      assert.equal(ctx.resumeCalls, 1, 'the beep resumes while the context hangs');
      assert.equal(tones.length, 1, 'the tone fires exactly once');
      assert.ok(tones[0].started, 'the oscillator runs');
    });
  } finally {
    if (previous === undefined) delete g.AudioContext;
    else g.AudioContext = previous;
  }
});

test('When the decoder goes down the dialog shows the manual entry: frames the decoder rejects count down and the fallback comes', async () => {
  // The kiosk rescue's front door (v2.105.13): the camera delivers pixels,
  // the decoder rejects every frame - twenty-four at the 125ms tick and the
  // give-up trips. The give-up dumps the last frame, asks the pool for the
  // HRI second pass, the harness answers with an empty pool, the checkerboard
  // yields no digits and the rescue degrades to the manual entry - the tip
  // rides with it.
  const restore = await fakeScanCamera({}, []);
  const g = /** @type {any} */ (globalThis);
  // A frame the reader rejects: unlike a blank '' frame a throw counts
  // toward the give-up, so 24 of them trip it in ~3s.
  g.__zxingDecode = () => { throw new Error('no barcode'); };
  try {
    await withPantry(FULL, async (page) => {
      await page.tap('.page-toolbar [data-action="scan-barcode"]');
      const { panel } = page.openDialog();
      await settle(10);
      feedPixels(panel);
      // 24 rejected frames at real 125ms, then the give-up and its HRI
      // second pass. settle() is setImmediate rounds - the real timer
      // cadence needs real time.
      await new Promise((resolve) => globalThis.setTimeout(resolve, 4200));
      const box = /** @type {any} */ (panel.querySelector('#pantry-scan-fallback'));
      assert.ok(box, 'the fallback box stands in the dialog');
      assert.equal(box.hidden, false, 'it is visible - decoder down is no silent death');
      const text = /** @type {any} */ (panel.querySelector('.barcode-scan__fallback-text'));
      // The hint rides behind the manual entry: the frame's HRI pass
      // (v2.105.13) found no digits, so the rescue degraded to the fallback
      // and the tip - farther, more light - came with it.
      assert.equal(text.textContent, 'extensions.pantry-scan.manualFallback extensions.pantry-scan.hriHint');
      assert.ok(page.asked.includes('/pantry/scan-pool'), 'the give-up asked the pool before it degraded');
    });
  } finally {
    delete g.__zxingDecode;
    restore();
  }
});

test('The session log rides to the server: the decoder-down give-up flushes the buffer to /pantry/scan-diagnostics', async () => {
  // The kiosk console (v2.105.9): the modal buffers what happens and posts
  // the buffer when the session ends. A camera that never delivers pixels
  // counts 24 frames down - the flush must carry the story: the open, the
  // camera, the rejected frames (deduped samples) and the give-up itself.
  const /** @type {any[]} */ calls = [];
  const restore = await fakeScanCamera({}, calls);
  const g = /** @type {any} */ (globalThis);
  // A frame the reader rejects: unlike a blank '' frame a throw counts
  // toward the give-up, so 24 of them trip it in ~3s.
  g.__zxingDecode = () => { throw new Error('no barcode'); };
  try {
    await withPantry(FULL, async (page) => {
      await page.tap('.page-toolbar [data-action="scan-barcode"]');
      const { panel } = page.openDialog();
      await settle(10);
      feedPixels(panel);
      // 24 frames at the real 125ms tick, then the give-up and the flush.
      await new Promise((done) => globalThis.setTimeout(done, 4200));
      const flush = page.bodies.find((/** @type {any[]} */ b) => b[1] === '/pantry/scan-diagnostics');
      assert.ok(flush, 'the give-up flushed the session buffer to the server');
      const body = /** @type {any} */ (flush[2]);
      assert.equal(body.reason, 'decoder-down');
      assert.ok(Array.isArray(body.events) && body.events.length > 0, 'the buffer is not empty');
      const names = body.events.map((/** @type {any} */ e) => e.e);
      assert.ok(names.includes('open'), 'the session starts with the open');
      assert.ok(names.includes('camera'), 'the track settings ride along');
      assert.ok(names.includes('decoder-ready'), 'the decoder got up before it went down');
      assert.ok(names.includes('capture-ok'), 'the capture pixel check found the frame before decoding');
      assert.ok(names.includes('decode-throw'), 'a rejected frame was sampled');
      assert.ok(names.filter((/** @type {string} */ e) => e === 'decode-throw').length <= 2, 'the throws are deduped samples, not a stream');
      assert.ok(names.includes('giveup'), 'the give-up is the last word');
    });
  } finally {
    delete g.__zxingDecode;
    restore();
  }
});

/**
 * A camera for the harness: fake stream, play() on the FakeElement, a track
 * whose capabilities the test names and whose applyConstraints calls land in
 * `calls`. The frames start blank - the test lets the video reach
 * HAVE_CURRENT_DATA itself, like a real camera taking a moment. Returns the
 * restore.
 * @param {any} caps
 * @param {any[]} calls
 */
async function fakeScanCamera(caps, calls) {
  const { FakeElement } = await import('./fake-dom.js');
  /** @type {any} */ (FakeElement.prototype).play = () => Promise.resolve();
  const nav = /** @type {any} */ (globalThis.navigator);
  const prevMedia = nav.mediaDevices;
  Object.defineProperty(nav, 'mediaDevices', {
    value: {
      getUserMedia: async () => ({
        getTracks: () => [],
        getVideoTracks: () => [{ getCapabilities: () => caps, applyConstraints: async (/** @type {any} */ c) => { calls.push(c); }, stop() {} }],
      }),
    },
    configurable: true,
    writable: true,
  });
  return () => {
    if (prevMedia === undefined) delete nav.mediaDevices;
    else nav.mediaDevices = prevMedia;
    delete /** @type {any} */ (FakeElement.prototype).play;
  };
}

/** Lets the harness video deliver pixels, the way a real camera does once
 *  the stream runs. @param {any} panel */
function feedPixels(panel) {
  const video = /** @type {any} */ (panel.querySelector('.barcode-scan__video'));
  video.readyState = 2;
  video.videoWidth = 640;
  video.videoHeight = 480;
}

test('A code fires only across frames: three sightings confirm it, the focus gets its nudge, and two frames stay a guess', async () => {
  // The confirmation (v2.105.5): one frame's reading is a guess - glare, a
  // reflection, a half-seen stripe. The same code across three frames is a
  // barcode. Along the way the track is asked for continuous autofocus, and
  // the first sighting nudges the focus to the centre of the frame.
  /** @type {any[]} */
  const calls = [];
  const restore = await fakeScanCamera({ focusMode: ['continuous', 'auto'], pointsOfInterest: true }, calls);
  const g = /** @type {any} */ (globalThis);
  g.__zxingDecode = () => '4271433322032';
  try {
    await withPantry(FULL, async (page) => {
      await page.tap('.page-toolbar [data-action="scan-barcode"]');
      const { panel } = page.openDialog();
      await settle(10); // startScan ran: the stream is attached, the decoder ticks on blank frames
      feedPixels(panel);
      const scanStage = /** @type {any} */ (panel.querySelector('[data-scan-stage="scan"]'));
      // First sighting at the next tick (at most 125ms away), the second
      // 125ms after that. The fire needs the third - earliest 250ms after
      // the first - so at 250ms the dialog is still on the camera.
      await new Promise((done) => globalThis.setTimeout(done, 250));
      assert.equal(scanStage.hidden, false, 'two sightings of the same code are a guess - still scanning');
      // Two constraint calls so far: the continuous autofocus at the start.
      // (The merged tune lands ~2.25s in - the code fires long before.)
      assert.ok(calls.length >= 1, 'the focus ran at least once: continuous at start');
      assert.deepEqual(calls[0], { advanced: [{ focusMode: 'continuous' }] }, 'the stream asks for continuous autofocus');
      // The third sighting (~375ms after the first) fires: the session
      // stops, the dialog moves to the lookup, the form follows.
      await new Promise((done) => globalThis.setTimeout(done, 1000));
      assert.equal(scanStage.hidden, true, 'three frames of the same code: it is a barcode');
      const nudge = calls.find((/** @type {any} */ c) => c.advanced && c.advanced[0] && c.advanced[0].pointsOfInterest !== undefined);
      assert.ok(nudge, 'the nudge landed on the first sighting');
      assert.deepEqual(nudge.advanced[0], { pointsOfInterest: [{ x: 0.5, y: 0.5 }] }, 'the nudge aims at the centre of the frame');
    });
  } finally {
    delete g.__zxingDecode;
    restore();
  }
});

test('The camera is tuned once the stream runs: one merged call asks for everything the track supports', async () => {
  // The tune (v2.105.6): the constraints only stick once the track runs
  // (html5-qrcode #820), so ~2.25s after the stream starts ONE merged call
  // asks for what the capabilities name - continuous focus, a zoom within
  // 2x, the focus distance, the frame rate, the native resolution.
  /** @type {any[]} */
  const calls = [];
  const restore = await fakeScanCamera({
    focusMode: ['continuous', 'auto'],
    zoom: { min: 1, max: 4 },
    focusDistance: { min: 1, max: 10 },
    frameRate: 30,
    width: 1920,
    height: 1080,
  }, calls);
  const g = /** @type {any} */ (globalThis);
  // A frame the reader rejects: a throw (unlike a blank '' frame it counts
  // toward the give-up) - 3s of ticks stay under the 24, the decoder runs
  // on and the tune lands.
  g.__zxingDecode = () => { throw new Error('no barcode'); };
  try {
    await withPantry(FULL, async (page) => {
      await page.tap('.page-toolbar [data-action="scan-barcode"]');
      const { panel } = page.openDialog();
      await settle(10);
      feedPixels(panel);
      // The tune lands ~2.25s after the stream starts; at 3s it has.
      await new Promise((done) => globalThis.setTimeout(done, 3000));
      const tune = calls.find((/** @type {any} */ c) => c.advanced && c.advanced[0] && c.advanced[0].zoom !== undefined);
      assert.ok(tune, 'the tune landed: a merged call carrying the zoom');
      assert.deepEqual(tune.advanced[0], {
        focusMode: 'continuous',
        zoom: 2,
        focusDistance: 1,
      }, 'focus, zoom (clamped at 2) and focus distance in one advanced set');
      assert.equal(tune.frameRate.ideal, 30, 'the frame rate comes from the capabilities');
      assert.equal(tune.width.ideal, 1920, 'the native resolution goes out too');
      assert.equal(tune.height.ideal, 1080, 'and with it');
    });
  } finally {
    delete g.__zxingDecode;
    restore();
  }
});

test('WebKit capabilities: zoom and focusDistance are plain numbers there, not only ranges - the tune reads both shapes', async () => {
  const { tuneConstraints } = await import('../public/pages/pantry/barcode-scan.ts');
  assert.deepEqual(tuneConstraints({ zoom: 4, focusDistance: 0.5, frameRate: 30 }), {
    frameRate: { ideal: 30 },
    advanced: [{ zoom: 2, focusDistance: 0.5 }],
  }, 'the numeric zoom maximum is clamped at 2x and the numeric focus distance is used');
  assert.deepEqual(tuneConstraints({ focusMode: ['continuous', 'auto'], zoom: { min: 1, max: 5 }, focusDistance: { min: 1, max: 10 } }), {
    advanced: [{ focusMode: 'continuous', zoom: 2, focusDistance: 1 }],
  }, 'the Chrome range shape keeps working');
  assert.equal(tuneConstraints({}), null, 'nothing named: no call at all');
});

test('A blank capture is measurable: sampledLumaRange tells a dead canvas from a camera frame', async () => {
  const { sampledLumaRange } = await import('../public/pages/pantry/barcode-scan.ts');
  const blank = { width: 4, height: 4, data: new Uint8ClampedArray(4 * 4 * 4) };
  assert.deepEqual(sampledLumaRange(blank), { min: 0, max: 0 }, 'transparent black is a blank frame');
  const flat = { width: 4, height: 4, data: new Uint8ClampedArray(4 * 4 * 4).fill(120) };
  assert.deepEqual(sampledLumaRange(flat), { min: 120, max: 120 }, 'one flat colour has no signal either');
  const frame = { width: 4, height: 4, data: new Uint8ClampedArray(4 * 4 * 4) };
  for (let i = 0; i < frame.data.length; i += 4) {
    frame.data[i] = frame.data[i + 1] = frame.data[i + 2] = 230;
    frame.data[i + 3] = 255;
  }
  frame.data[0] = frame.data[1] = frame.data[2] = 20;
  const range = sampledLumaRange(frame);
  assert.ok(range.max - range.min > 100, 'a frame with dark and bright pixels carries a range');
});

test('A dead capture canvas switches strategy: three blank reads rotate the capture and the first real frame locks it', async () => {
  /** @type {any[]} */
  const calls = [];
  const restore = await fakeScanCamera({}, calls);
  const g = /** @type {any} */ (globalThis);
  g.__fakeCanvasBlank = 3; // the plain strategy reads blank three frames in a row
  g.__zxingDecode = () => '';
  try {
    await withPantry(FULL, async (page) => {
      await page.tap('.page-toolbar [data-action="scan-barcode"]');
      const { panel } = page.openDialog();
      await settle(10);
      feedPixels(panel);
      await new Promise((done) => globalThis.setTimeout(done, 700));
      panel.querySelector('#pantry-scan-diag')?.click();
      await new Promise((done) => globalThis.setTimeout(done, 300));
      const stats = /** @type {any} */ (panel.querySelector('#pantry-scan-diag-stats')).textContent;
      assert.match(stats, /px 20-230 redraw/, `the capture rotated to the next strategy and locked it (${stats})`);
      const fallback = /** @type {any} */ (panel.querySelector('#pantry-scan-fallback'));
      assert.equal(fallback.hidden, true, 'a switched capture that found pixels never trips the give-up');
    });
  } finally {
    delete g.__fakeCanvasBlank;
    delete g.__zxingDecode;
    restore();
  }
});

test('A hand-held barcode: the sightings come from anywhere in the frame and still confirm', async () => {
  // The position-agnostic confirmation (v2.105.6): the object cannot hold
  // still - the code sits left, centre, right, the frames in between are
  // empty. The sightings are matched by code alone, never by position, and
  // the 6s window outlasts the wobble: three sightings confirm even with
  // gaps between them.
  /** @type {any[]} */
  const calls = [];
  const restore = await fakeScanCamera({}, calls);
  const g = /** @type {any} */ (globalThis);
  let n = 0;
  /** @type {number[]} */
  const seen = [];
  g.__zxingDecode = () => {
    n += 1;
    if (n === 1 || n === 4 || n === 7) {
      seen.push(n);
      return '4271433322032';
    }
    return '';
  };
  try {
    await withPantry(FULL, async (page) => {
      await page.tap('.page-toolbar [data-action="scan-barcode"]');
      const { panel } = page.openDialog();
      await settle(10);
      feedPixels(panel);
      // The three sightings land on the 1st, 4th and 7th frame (~375ms
      // apart): the third fires at ~750ms, all inside the 6s window. The
      // wait is generous - the harness tick can stretch under load.
      await new Promise((done) => globalThis.setTimeout(done, 2000));
      const scanStage = /** @type {any} */ (panel.querySelector('[data-scan-stage="scan"]'));
      const progressStage = /** @type {any} */ (panel.querySelector('[data-scan-stage="progress"]'));
      const formStage = /** @type {any} */ (panel.querySelector('[data-scan-stage="form"]'));
      const offScan = scanStage.hidden && (progressStage.hidden || formStage.hidden);
      assert.ok(seen.includes(1) && seen.includes(4) && seen.includes(7), `the three sightings landed (saw ${seen.join(',')} of 1,4,7) - the gaps were real frames`);
      assert.ok(offScan, `the code confirmed across the gaps - the dialog left the camera (frames: ${n})`);
      assert.deepEqual(calls, [], 'a camera without the extended constraints stays untouched');
    });
  } finally {
    delete g.__zxingDecode;
    restore();
  }
});

test("A single frame's reading is a guess: the code that appears once expires - no lookup, no blank-form false positive", async () => {
  // The false positive the confirmation kills: a frame the reader misreads
  // once (a reflection, half a stripe) used to fire the lookup straight
  // away. Now one sighting makes a candidate, and a candidate that stops
  // appearing expires. The camera without the extended constraints keeps
  // its focus - no constraint call - and a frame without a barcode is the
  // everyday case, not a dead decoder: no give-up either.
  /** @type {any[]} */
  const calls = [];
  const restore = await fakeScanCamera({}, calls);
  const g = /** @type {any} */ (globalThis);
  let sightings = 0;
  g.__zxingDecode = () => {
    sightings += 1;
    return sightings === 1 ? '4271433322032' : '';
  };
  try {
    await withPantry(FULL, async (page) => {
      await page.tap('.page-toolbar [data-action="scan-barcode"]');
      const { panel } = page.openDialog();
      await settle(10);
      feedPixels(panel);
      // 28+ frames at the 125ms tick: one sighting, then nothing but empty
      // frames. The dialog stays on the camera the whole way.
      await new Promise((done) => globalThis.setTimeout(done, 3600));
      assert.ok(sightings >= 10, 'the frames kept decoding');
      assert.equal(/** @type {any} */ (panel.querySelector('[data-scan-stage="scan"]')).hidden, false, 'still scanning');
      assert.equal(/** @type {any} */ (panel.querySelector('[data-scan-stage="progress"]')).hidden, true, 'no lookup fired');
      assert.equal(/** @type {any} */ (panel.querySelector('#pantry-scan-fallback')).hidden, true, 'and no give-up either');
      assert.deepEqual(calls, [], 'a camera without the extended constraints keeps its focus');
    });
  } finally {
    delete g.__zxingDecode;
    restore();
  }
});

// ---------------------------------------------------------------
// Confirm: dump-on-confirm + the template pool harvest (v2.105.13)
// ---------------------------------------------------------------

test('A confirmed code dumps its frame and seeds the pool: the 13-digit EAN-13 posts its HRI glyphs, the UPC-A rides the dump only', async () => {
  // The phone side of the rescue: every confirmed code dumps (the confirm
  // frame is the one the harvest reads), and a 13-digit EAN-13 additionally
  // harvests the frame's HRI digit band, labeled by the code zxing just
  // proved, and posts it to /pantry/scan-pool for the kiosk to classify.
  // The canvas carries the synthetic reference frame (test/hri-frames.js),
  // so the harvest has real bars and digits to read.
  const restore = await fakeScanCamera({}, []);
  const g = /** @type {any} */ (globalThis);
  g.__zxingDecode = () => '5060342470515';
  g.__fakeCanvasHri = hriFrame();
  try {
    await withPantry(FULL, async (page) => {
      await page.tap('.page-toolbar [data-action="scan-barcode"]');
      const { panel } = page.openDialog();
      await settle(10);
      feedPixels(panel);
      await new Promise((done) => globalThis.setTimeout(done, 1400));
      assert.ok(page.asked.includes('POST /pantry/scan-frame'), 'the confirm frame dumped too - not just the first decode');
      const dumps = page.bodies.filter((/** @type {any[]} */ b) => b[1] === '/pantry/scan-frame');
      assert.ok(dumps.length >= 1, 'the dump is recorded');
      // The 13-digit code harvests: the pool POST went out with the glyphs.
      const pool = page.bodies.find((/** @type {any[]} */ b) => b[1] === '/pantry/scan-pool');
      assert.ok(pool, 'the 13-digit confirm posted to the pool');
      const templates = /** @type {any} */ (pool[2]).templates;
      assert.ok(templates && typeof templates === 'object', 'the body carries the templates');
      for (const key of Object.keys(templates)) {
        assert.match(key, /^[0-9]$/, 'one digit key per entry');
        assert.equal(templates[key].vec.length, 560, 'the vector is 20x28');
      }
      assert.ok(Object.keys(templates).length >= 8, 'the digits of the code made it in');
    });
  } finally {
    delete g.__zxingDecode;
    delete g.__fakeCanvasHri;
    restore();
  }
});

test('A 12-digit UPC-A confirms without a pool seed: only the 13-digit EAN-13 feeds the kiosk', async () => {
  const restore = await fakeScanCamera({}, []);
  const g = /** @type {any} */ (globalThis);
  g.__zxingDecode = () => '427143332203';
  // The same harvestable frame as the EAN-13 test: the frame could seed the
  // pool, but the 12-digit code has no 13th digit to label it with.
  g.__fakeCanvasHri = hriFrame();
  try {
    await withPantry(FULL, async (page) => {
      await page.tap('.page-toolbar [data-action="scan-barcode"]');
      const { panel } = page.openDialog();
      await settle(10);
      feedPixels(panel);
      await new Promise((done) => globalThis.setTimeout(done, 1400));
      assert.ok(page.asked.includes('POST /pantry/scan-frame'), 'the dump rides any confirm');
      assert.equal(page.asked.includes('POST /pantry/scan-pool'), false, 'a UPC-A has no 13th digit to label - no seed');
    });
  } finally {
    delete g.__zxingDecode;
    delete g.__fakeCanvasHri;
    restore();
  }
});

// ---------------------------------------------------------------
// Frame dump: the exact pixels the decoder sees, as P6 PPM
// ---------------------------------------------------------------

test('imageToPpm: the header names the frame, the pixels follow as RGB and the alpha drops', async () => {
  const { imageToPpm } = await import('../public/pages/pantry/barcode-scan.ts');
  const ppm = imageToPpm({ width: 2, height: 1, data: [10, 20, 30, 255, 40, 50, 60, 128] });
  const header = String.fromCharCode(...ppm.subarray(0, 11));
  assert.equal(header, 'P6\n2 1\n255\n', 'magic, dimensions, maxval, one newline each');
  assert.deepEqual([...ppm.subarray(11)], [10, 20, 30, 40, 50, 60], 'three bytes per pixel, the alpha dropped');
  assert.equal(ppm.length, 11 + 2 * 1 * 3, 'nothing else rides along');
});

test('The first decoded frame goes to the server: the field evidence for a scan that finds nothing', async () => {
  // The wall iPad case: the decoder runs, the frame has pixels, findings stay
  // 0. The frame the decoder FIRST saw is posted as a PPM the moment it is
  // decoded - before the code even confirms - so the data directory holds
  // exactly what readBarcodes was handed.
  const restore = await fakeScanCamera({}, []);
  const g = /** @type {any} */ (globalThis);
  g.__zxingDecode = () => '4271433322032';
  try {
    await withPantry(FULL, async (page) => {
      await page.tap('.page-toolbar [data-action="scan-barcode"]');
      const { panel } = page.openDialog();
      await settle(10);
      feedPixels(panel);
      await new Promise((done) => globalThis.setTimeout(done, 1400));
      assert.ok(page.asked.includes('POST /pantry/scan-frame'), 'the frame dump reached the network layer');
      const dump = page.bodies.find((/** @type {any} */ b) => b[1] === '/pantry/scan-frame');
      assert.ok(dump, 'the dump is one of the recorded writes');
      const ppm = /** @type {Uint8Array} */ (dump[2]);
      const header = String.fromCharCode(...ppm.subarray(0, 15));
      assert.equal(header, 'P6\n640 480\n255\n', 'the frame carries the capture dimensions');
      assert.equal(ppm.length, 15 + 640 * 480 * 3, 'the full frame follows the header');
    });
  } finally {
    delete g.__zxingDecode;
    restore();
  }
});

test('The give-up dumps its last frame: a session that never confirms keeps the frame that proves it', async () => {
  // 24 throwing frames at the real cadence: the give-up fires, the manual
  // entry takes over - and the LAST frame the decoder saw is on the server
  // before the fallback replaces the camera.
  const restore = await fakeScanCamera({}, []);
  const g = /** @type {any} */ (globalThis);
  g.__zxingDecode = () => { throw new Error('no barcode'); };
  try {
    await withPantry(FULL, async (page) => {
      await page.tap('.page-toolbar [data-action="scan-barcode"]');
      const { panel } = page.openDialog();
      await settle(10);
      feedPixels(panel);
      await new Promise((done) => globalThis.setTimeout(done, 4200));
      const fallback = /** @type {any} */ (panel.querySelector('#pantry-scan-fallback'));
      assert.equal(fallback.hidden, false, 'the give-up landed - the manual entry stands');
      assert.ok(page.asked.includes('POST /pantry/scan-frame'), 'the last frame went with it');
      const dump = page.bodies.find((/** @type {any} */ b) => b[1] === '/pantry/scan-frame');
      assert.ok(dump, 'the dump is one of the recorded writes');
      const ppm = /** @type {Uint8Array} */ (dump[2]);
      assert.equal(String.fromCharCode(...ppm.subarray(0, 2)), 'P6', 'a real PPM frame');
    });
  } finally {
    delete g.__zxingDecode;
    restore();
  }
});

test('The panel button dumps the frame right now: one tap, one file, one toast', async () => {
  // The manual second chance beside the automatic dumps: the button sits in
  // the field panel, visible while the panel is open, hidden with it.
  const restore = await fakeScanCamera({}, []);
  const g = /** @type {any} */ (globalThis);
  g.__zxingDecode = () => '';
  try {
    await withPantry(FULL, async (page) => {
      await page.tap('.page-toolbar [data-action="scan-barcode"]');
      const { panel } = page.openDialog();
      await settle(10);
      feedPixels(panel);
      const dumpBtn = /** @type {any} */ (panel.querySelector('#pantry-scan-dump'));
      assert.ok(dumpBtn, 'the dump button stands in the dialog');
      assert.equal(dumpBtn.hidden, true, 'hidden until the panel opens');
      assert.equal(page.asked.includes('POST /pantry/scan-frame'), false, 'no dump before the button');
      panel.querySelector('#pantry-scan-diag')?.click();
      await new Promise((done) => globalThis.setTimeout(done, 300));
      assert.equal(dumpBtn.hidden, false, 'the panel shows it with the frame and the counters');
      dumpBtn.click();
      await settle(5);
      assert.ok(page.asked.includes('POST /pantry/scan-frame'), 'the tap posted the frame');
      assert.deepEqual(page.toasts.at(-1), ['extensions.pantry-scan.dumpSaved', 'success'], 'the toast names the saved file');
    });
  } finally {
    delete g.__zxingDecode;
    restore();
  }
});
