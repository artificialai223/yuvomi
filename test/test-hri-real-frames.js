/**
 * Tests: die HRI-Engine gegen die echten Dump-Frames aus test/fixtures/hri/
 * (Manifest: test/fixtures/hri/manifest.json, Loader: test/hri-fixtures.js).
 *
 * WARUM: Die synthetischen Frames (test/hri-frames.js) kalibrieren die Gates,
 * aber zwei Feld-Fehlklassen leben nur in echten Frames: Frame 15 (hell,
 * Regal-Etikett) - Striver-Kontamination, Barschwänze und Schattenstreifen
 * (w=4..6) gewannen die Ernte-Slots 0/3/4/8 bis das Width-Floor (w>=12) in
 * harvestTemplates sie aussortiert; Frame 16 (dunkel, Kiosk, gekippt) -
 * Neigung ~ -0.41, der Run-Gate verschmilzt Ziffern+Schmieren+Schatten zu
 * einem 468-Zeilen-Run, die Band-Rescue schiebt ein 160-Zeilen-Fenster
 * drauf und ghMax (max(100, rows)) deckelt die Blob-Hoehe.
 *
 * Ausfuehren: node --loader ./test/test-browser-loader.mjs --test test/test-hri-real-frames.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPPM, fixturePath, loadManifest } from './hri-fixtures.js';
import { hriFrame, HRI_GT } from './hri-frames.js';
import {
  planeOf,
  hriPickBlobs,
  harvestTemplates,
} from '../public/pages/pantry/hri-ocr.ts';

const manifest = loadManifest();
const f15 = manifest.frames.find((f) => f.file === 'frame15.ppm');
const f16 = manifest.frames.find((f) => f.file === 'frame16.ppm');
const img15 = loadPPM(fixturePath('frame15.ppm'));
const img16 = loadPPM(fixturePath('frame16.ppm'));

test('fixtures: the corpus matches its manifest', () => {
  assert.equal(img15.width, f15.w);
  assert.equal(img15.height, f15.h);
  assert.equal(img16.width, f16.w);
  assert.equal(img16.height, f16.h);
});

test('frame15: the bright shelf label picks one band of 14 blobs over 63 rows', () => {
  const r = hriPickBlobs(planeOf(img15));
  assert.ok(r.pick, 'a band must be picked');
  assert.equal(r.pick.band.rows, 63);
  assert.equal(r.pick.band.blobs.length, 14);
});

test('frame15: the harvest keeps real digits only - no sliver wins a slot', () => {
  const pool = harvestTemplates(img15, f15.code);
  // The sliver-contaminated harvest was [0,3,4,7,8] with fills up to 0.91;
  // the width floor leaves the three digits the column scan found whole.
  assert.deepEqual(Object.keys(pool).sort(), ['0', '4', '7']);
  for (const [d, tpl] of Object.entries(pool)) {
    assert.ok(tpl.fill <= 0.55, `digit ${d}: fill ${tpl.fill} - a sliver won`);
    assert.ok(tpl.vec.length > 0, `digit ${d}: empty vec`);
  }
});

test('frame16: tilt + rescue + ghMax - the 160-row window keeps 14 blobs', () => {
  const r = hriPickBlobs(planeOf(img16));
  assert.ok(r.pick, 'a band must be picked (cand276 + rescue)');
  // The rescue slides a gate-sized window: exactly 160 rows, never more.
  assert.equal(r.pick.band.rows, 160);
  assert.equal(r.pick.band.blobs.length, 14);
  for (const b of r.pick.band.blobs) {
    assert.ok(b.h >= 8 && b.h <= 160, `blob ${b.x0}..${b.x1}: h=${b.h} outside ghMax`);
  }
});

test('synthetic guard: the width floor spares the narrowest real digit (1 at w=12)', () => {
  const pool = harvestTemplates(hriFrame(), HRI_GT);
  assert.equal(Object.keys(pool).length, 8);
  assert.ok('1' in pool, "the '1' (w=12, the floor's calibration point) must survive");
});