// Shared loader for the real-frame HRI fixture corpus (test/fixtures/hri/):
// the PPM reader the probes grew, the manifest, and the frame paths. Used by
// test/test-hri-real-frames.js and scripts/probe-hri-frames.mjs.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Directory of the fixture corpus. */
export const FIXTURE_DIR = join(here, 'fixtures', 'hri');

/** Absolute path of a fixture frame by name. */
export function fixturePath(name) {
  return join(FIXTURE_DIR, name);
}

/** The corpus manifest: one entry per frame (file, geometry, code, class). */
export function loadManifest() {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, 'manifest.json'), 'utf8'));
}

/**
 * A binary PPM (P6) as the engine's FrameImage: width, height, RGBA data.
 * The dumped frames are the camera's raw RGB, so alpha is pinned to 255.
 */
export function loadPPM(file) {
  const buf = readFileSync(file);
  let pos = 0;
  const tok = () => {
    for (;;) {
      while (pos < buf.length && (buf[pos] === 32 || buf[pos] === 10 || buf[pos] === 13 || buf[pos] === 9)) pos += 1;
      if (buf[pos] === 35) {
        while (pos < buf.length && buf[pos] !== 10) pos += 1;
        continue;
      }
      break;
    }
    const start = pos;
    while (pos < buf.length && buf[pos] > 32 && buf[pos] !== 35) pos += 1;
    return buf.subarray(start, pos).toString('ascii');
  };
  tok();
  const w = Number(tok());
  const h = Number(tok());
  tok();
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    data[i * 4] = buf[pos + i * 3];
    data[i * 4 + 1] = buf[pos + i * 3 + 1];
    data[i * 4 + 2] = buf[pos + i * 3 + 2];
    data[i * 4 + 3] = 255;
  }
  pos += w * h * 3;
  return { width: w, height: h, data };
}