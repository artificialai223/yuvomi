/**
 * The HRI diagnosis probe: every frame in test/fixtures/hri/ (manifest.json)
 * through the engine with the trace on - the full decision trail (bar band,
 * candidates, election, shear, rescue, blobs), the picked band's blob table
 * and, when the manifest names the code, the harvest it seeds. This is the
 * field-failure loop without the phone: the kiosk posts the same trace lines
 * into the scan diagnostics log; the probe prints them for a dumped frame.
 *
 * usage: node --loader ./test/test-browser-loader.mjs scripts/probe-hri-frames.mjs
 */
import { loadPPM, fixturePath, loadManifest } from '../test/hri-fixtures.js';
import {
  planeOf,
  hriPickBlobs,
  harvestTemplates,
  setHriTrace,
  hriTraceDump,
} from '../public/pages/pantry/hri-ocr.ts';

const manifest = loadManifest();

for (const f of manifest.frames) {
  console.log(`=== ${f.file} ${f.w}x${f.h} ${f.orientation} class=${f.failureClass} code=${f.code ?? '?'}`);
  console.log(`    ${f.notes}`);
  const img = loadPPM(fixturePath(f.file));

  setHriTrace(true);
  const r = hriPickBlobs(planeOf(img));
  const pickLines = hriTraceDump();
  setHriTrace(false);

  console.log(`  yBar=${r.yBar} thr=${r.thr} pick=${r.pick ? r.pick.barBot : 'NONE'}`);
  for (const line of pickLines) console.log(`  | ${line}`);

  if (r.pick) {
    const b = r.pick.band;
    console.log(`  band y ${b.y0}..${b.y1} rows=${b.rows} blobs=${b.blobs.length} note=${b.note}`);
    for (const m of b.blobs)
      console.log(`  blob ${m.x0}..${m.x1} y ${m.y0}..${m.y1} w=${m.w} h=${m.h} dark=${m.dark} fill=${m.fill.toFixed(2)} why=${m.why}`);
  }

  if (f.code) {
    setHriTrace(true);
    const pool = harvestTemplates(img, f.code);
    const harvestLines = hriTraceDump();
    setHriTrace(false);
    for (const line of harvestLines) console.log(`  | ${line}`);
    const detail = Object.entries(pool)
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([d, t]) => `${d}@${t.fill.toFixed(2)}`)
      .join(' ');
    console.log(`  pool ${Object.keys(pool).length}: ${detail}`);
  }
  console.log('');
}