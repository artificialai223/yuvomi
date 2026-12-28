/**
 * Tests: die HRI-Rettung als Engine (public/pages/pantry/hri-ocr.ts) gegen
 * die synthetischen Referenzframes aus test/hri-frames.js.
 *
 * WARUM: Die beiden Einstiege - harvestTemplates (die Ernte beim Confirm)
 * und readCodeFromFrame (der zweite Durchlauf beim Aufgeben) - tragen die
 * ganze Rettung. Hier läuft das Gate, das der Probe auf der Familie
 * bestand: ein gemaltes EAN-13-Frame mit HRI-Ziffern wird geerntet und mit
 * geerntetem Pool wieder gelesen; leerer Pool und frame ohne Striche
 * degradieren zu null statt zu werfen.
 *
 * Ausfuehren: node --loader ./test/test-browser-loader.mjs --test test/test-hri-ocr.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hriFrame, hriFrameDrift, HRI_GT } from './hri-frames.js';
import {
  harvestTemplates,
  readCodeFromFrame,
  checkDigit,
  GRID_W,
  GRID_H,
  VEC_LEN,
} from '../public/pages/pantry/hri-ocr.ts';

/** Ein Frame ohne Striche: das Schachbrettmuster des Harness (8px Zellen). */
function checkerFrame(w = 640, h = 480, cell = 8) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1)
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      const v = ((Math.floor(x / cell) + Math.floor(y / cell)) & 1) ? 230 : 20;
      data[i] = data[i + 1] = data[i + 2] = v;
      data[i + 3] = 255;
    }
  return { width: w, height: h, data };
}

test('harvestTemplates: the confirmed code labels the frame - one 20x28 template per digit it saw', () => {
  const pool = harvestTemplates(hriFrame(), HRI_GT);
  // GT12 = 060342470515: the eight distinct digits, each a full vector.
  for (const digit of new Set(HRI_GT.slice(1))) {
    const tpl = pool[digit];
    assert.ok(tpl, `digit ${digit} made it into the pool`);
    assert.equal(tpl.vec.length, VEC_LEN, 'the vector is the 20x28 grid');
    assert.ok(tpl.vec.every((v) => Number.isFinite(v)), 'every float is finite');
    assert.ok(tpl.fill > 0.1 && tpl.fill <= 1, `digit ${digit} carries its fill`);
  }
  for (const key of Object.keys(pool)) assert.match(key, /^[0-9]$/, 'nothing but digit keys');
  assert.equal(GRID_W * GRID_H, VEC_LEN, 'the grid constants agree with the vector');
  assert.equal(GRID_H, 28);
});

test('harvestTemplates: a code that is not 13 digits harvests nothing', () => {
  assert.deepEqual(harvestTemplates(hriFrame(), '427143332203'), {}, 'the UPC-A gate holds');
  assert.deepEqual(harvestTemplates(hriFrame(), 'abc'), {});
});

test('readCodeFromFrame: a seeded pool reads the frame back to the confirmed code', () => {
  const frame = hriFrame();
  const pool = harvestTemplates(frame, HRI_GT);
  assert.ok(Object.keys(pool).length >= 8, 'the pool is seeded first');
  assert.equal(readCodeFromFrame(frame, pool), HRI_GT, 'the round trip closes');
});

test('readCodeFromFrame: the drift geometry still round-trips', () => {
  const frame = hriFrameDrift();
  const pool = harvestTemplates(frame, HRI_GT);
  assert.ok(Object.keys(pool).length >= 8, 'the second geometry harvests too');
  assert.equal(readCodeFromFrame(frame, pool), HRI_GT, 'scale and offset drift do not break the read');
});

test('readCodeFromFrame: an empty pool reads nothing - the kiosk degrades to the hint', () => {
  assert.equal(readCodeFromFrame(hriFrame(), {}), null, 'no templates, no code');
  assert.equal(readCodeFromFrame(hriFrame(), []), null, 'the harness answer degrades the same way');
});

test('A frame without bars: the checkerboard harvests nothing and reads nothing', () => {
  const pool = harvestTemplates(checkerFrame(), HRI_GT);
  assert.deepEqual(pool, {}, 'a dead frame seeds nothing');
  const rich = harvestTemplates(hriFrame(), HRI_GT);
  assert.equal(readCodeFromFrame(checkerFrame(), rich), null, 'a full pool over a dead frame stays null');
});

test('checkDigit: the code\'s first twelve digits carry the thirteenth', () => {
  // The engine's contract: the 13 blobs are lead + 12 slots, so checkDigit
  // gets lead + slots 1..11 - the first twelve digits of the full code.
  assert.equal(checkDigit([5, 0, 6, 0, 3, 4, 2, 4, 7, 0, 5, 1]), 5);
  assert.equal(checkDigit([5, 0, 6, 0, 3, 4, 2, 4, 7, 0, 5, 2]), 2);
});