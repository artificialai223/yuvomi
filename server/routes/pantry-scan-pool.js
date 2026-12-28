/**
 * Module: Pantry barcode-scan - template pool
 * Purpose: the kiosk/phone split of the HRI rescue (public/pages/pantry/
 *          hri-ocr.ts). The wall iPad's front camera cannot focus close
 *          enough - the field probes proved the defocus blurs the bars past
 *          zxing - while the phone scans the same code fine and its frames
 *          keep readable HRI digits. So the phone SEEDS and the kiosk
 *          CONSUMES: on every confirmed 13-digit code the modal harvests the
 *          frame's HRI glyph templates (labeled by the code zxing just
 *          proved) and posts them here; on give-up the modal GETs the pool
 *          and classifies the kiosk's own HRI digits against it.
 *
 *          One JSON file in the data directory: `pantry-scan-pool.json`,
 *          `{"<digit>": { "vec": [560 zero-mean unit-rms numbers], "fill":
 *          n }}` for the digits seen so far. Merge rule: best fill per digit
 *          wins - a phone's sharpest glyph for a digit replaces a weaker
 *          stored one, and the first seed sticks until a better comes.
 *
 *          The gate is the scan-settings one: mounted under /api/v1/pantry,
 *          the first segment names the module for the gate in front of it
 *          (scopes.js moduleForPath()), so every member with Pantry access -
 *          the wall tablet's member account included - can seed and consume.
 *          Nothing here is a secret: the OpenAPI schema is the whole gate -
 *          single-digit keys, exactly 560 finite numbers per template, fill
 *          0..1 - anything else answers the standard `reason: 'validation'`
 *          400. A missing or corrupt file is not an error either: GET
 *          answers `{ data: {} }`, the give-up path's cue to degrade to the
 *          manual fallback, and a write that fails (a full disk) is a
 *          warning, not an error the client could care about.
 */
// @ts-expect-error express 5 ships no type declarations (TS7016); new code type-checks clean
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import * as db from '../db.js';
import { createLogger } from '../logger.js';
import { validateRequest } from '../api/validate-request.ts';

const router = express.Router();
const log = createLogger('PantryScanPool');

/** The pool file in the data directory - one JSON object keyed '0'..'9'. */
export const POOL_FILE = 'pantry-scan-pool.json';

/** Template grid the harvest/classify pair agreed on (20x28 ink vectors). */
export const VEC_LEN = 560;

/** The directory the database lives in - where the pool file goes.
 *  `null` on an in-memory database: the routes answer, nothing is stored. */
function dataDir() {
  const dbPath = db.getPath();
  if (!dbPath || dbPath === ':memory:') return null;
  return path.dirname(path.resolve(dbPath));
}

/**
 * The stored pool, sanitized for the engine: single-digit keys, each a
 * 560-number finite vector. Missing file, unreadable file or a hand-edited
 * corrupt one all answer `{}` - an empty pool is the give-up path's cue to
 * degrade, never an error.
 * @param {string | null} dir
 */
function readPool(dir) {
  /** @type {Record<string, { vec: number[], fill: number }>} */
  const out = {};
  if (!dir) return out;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, POOL_FILE), 'utf8'));
  } catch {
    return out;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [d, t] of Object.entries(raw)) {
    if (!/^[0-9]$/.test(d)) continue;
    const vec = /** @type {{ vec?: unknown, fill?: unknown } | null | undefined} */ (t)?.vec;
    if (!Array.isArray(vec) || vec.length !== VEC_LEN) continue;
    if (!vec.every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
    out[d] = { vec, fill: Number(/** @type {{ fill?: unknown } | null} */ (t)?.fill) || 0 };
  }
  return out;
}

router.get('/', (/** @type {any} */ _req, /** @type {any} */ res) => {
  res.json({ data: readPool(dataDir()) });
});

router.post('/', validateRequest(), (/** @type {any} */ req, /** @type {any} */ res) => {
  const body = req.body ?? {};
  const incoming = body.templates ?? {};
  const dir = dataDir();
  const pool = readPool(dir);
  const stored = [];
  for (const [d, t] of Object.entries(incoming)) {
    const entry = /** @type {{ vec: number[], fill?: number }} */ (t);
    const fill = Number(entry.fill) || 0;
    const cur = pool[d];
    // Best fill per digit wins: the sharper glyph replaces the weaker stored
    // one, the first seed sticks until a better phone frame comes.
    if (!cur || fill > cur.fill) {
      pool[d] = { vec: entry.vec, fill };
      stored.push(d);
    }
  }
  if (dir) {
    try {
      fs.writeFileSync(path.join(dir, POOL_FILE), JSON.stringify(pool));
    } catch (err) {
      // The disk is the seed store; a full one must not turn a harvest into
      // an error the modal could care about (it never reads the answer).
      const e = /** @type {{ message?: string } | undefined} */ (err);
      log.warn('pool write failed', { error: String(e?.message ?? err) });
    }
  }
  log.info('scan pool', { user: req.authUserId ?? null, stored: stored.length, digits: Object.keys(pool).length });
  res.json({ data: { stored } });
});

export const __test = { POOL_FILE, VEC_LEN, dataDir, readPool };
export default router;