/**
 * Module: Pantry barcode-scan - session diagnostics
 * Purpose: the scan modal (public/pages/pantry/barcode-scan.ts) buffers what
 *          happened in a scan session - camera, decoder, frames, errors - and
 *          posts the buffer here when the session ends: the decoder goes down,
 *          a code is confirmed, the dialog closes. The wall iPad kiosk cannot
 *          open a console, so the server's disk is the console: one JSON line
 *          per flush in `pantry-scan-diagnostics.log` in the data directory,
 *          plus one mirror line in the server log. The retrieval is a
 *          docker exec away and the file goes to whoever debugs the scanner.
 *
 *          The gate is the scan-settings one: mounted under /api/v1/pantry,
 *          the first segment names the module for the gate in front of it
 *          (scopes.js moduleForPath()), so every member with Pantry access -
 *          the wall tablet's member account included - can report. Nothing
 *          here is a secret and nothing is a setting: the client caps what it
 *          sends (event count, string lengths, deduped throw samples), the
 *          schema refuses a flush over the event cap and the route rotates
 *          the file at MAX_FILE_BYTES. The body is written as it passed
 *          validation; the OpenAPI schema is the whole gate - a reason
 *          outside the four flush causes, a missing events array or an
 *          events array over the cap answer the standard `reason:
 *          'validation'` 400.
 *
 *          A flush with no events is never sent by the client (an empty
 *          buffer stays quiet), and a write that fails (a full disk) is a
 *          warning, not an error: the modal's flush is fire-and-forget and
 *          the scan must not learn about the log file.
 */
// @ts-expect-error express 5 ships no type declarations (TS7016); new code type-checks clean
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import * as db from '../db.js';
import { createLogger } from '../logger.js';
import { validateRequest } from '../api/validate-request.ts';

const router = express.Router();
const log = createLogger('PantryScanDiagnostics');

/** The file in the data directory - the retrieval target of a field report. */
export const DIAG_FILE = 'pantry-scan-diagnostics.log';

/** Rotates past this size: the full file moves to DIAG_FILE + '.1', one generation. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Events one flush may carry. The client caps below this (400); the route enforces. */
export const MAX_EVENTS = 500;

/** The directory the database lives in - where the diagnostics file goes.
 *  `null` on an in-memory database: the flush is answered, nothing is stored. */
function dataDir() {
  const dbPath = db.getPath();
  if (!dbPath || dbPath === ':memory:') return null;
  return path.dirname(path.resolve(dbPath));
}

/** Past MAX_FILE_BYTES the file moves to '.1' (replacing the previous
 *  generation); a missing file simply has nothing to rotate.
 *  @param {string} file */
function rotateIfNeeded(file) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return;
  }
  if (size <= MAX_FILE_BYTES) return;
  fs.renameSync(file, `${file}.1`);
}

router.post('/', validateRequest(), (/** @type {any} */ req, /** @type {any} */ res) => {
  const body = req.body ?? {};
  const events = (Array.isArray(body.events) ? body.events : []).slice(0, MAX_EVENTS);
  const entry = {
    at: new Date().toISOString(),
    user: req.authUserId ?? null,
    reason: body.reason,
    ua: String(req.get('user-agent') ?? '').slice(0, 300),
    events,
  };
  let stored = 0;
  const dir = dataDir();
  if (dir) {
    const file = path.join(dir, DIAG_FILE);
    try {
      rotateIfNeeded(file);
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
      stored = events.length;
    } catch (err) {
      // The disk is the console; a full one must not turn a flush into an
      // error the modal could care about (it never reads the answer anyway).
      const e = /** @type {{ message?: string } | undefined} */ (err);
      log.warn('diagnostics write failed', { reason: body.reason, error: String(e?.message ?? err) });
    }
  }
  log.info('scan diagnostics', { user: entry.user, reason: entry.reason, events: stored });
  res.json({ data: { stored } });
});

export const __test = { DIAG_FILE, MAX_FILE_BYTES, MAX_EVENTS, dataDir };
export default router;