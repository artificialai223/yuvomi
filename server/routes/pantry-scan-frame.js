/**
 * Module: Pantry barcode-scan - frame dump
 * Purpose: the field case the session log cannot answer: the wall iPad finds
 *          nothing (0 findings over 178 frames) while the phone scans the same
 *          barcode - the log says the decoder ran, not what the decoder saw.
 *          The scan modal (public/pages/pantry/barcode-scan.ts) therefore
 *          encodes the exact ImageData handed to readBarcodes as a raw P6
 *          (binary RGB) PPM and posts it here: the frame is the evidence, and
 *          a PPM is the one image format a probe can decode offline without a
 *          browser (the frame-dump probe reads it back and runs the engine on
 *          it). The dump fires three ways: the panel's "Dump frame" button,
 *          the first decode of a session, and the give-up - the last frame of
 *          a session that never confirms is the one worth keeping.
 *
 *          The wire format is raw on purpose. express.json() is type-scoped
 *          (application/json only) and defaultEmptyBody sets `req.body = {}`
 *          WITHOUT marking `req._body`, so the route-level express.raw()
 *          still reads the stream - the 6 MB frame passes every global parser
 *          untouched. The gate is the scan-settings one: mounted under
 *          /api/v1/pantry, the first segment names the module for the gate in
 *          front of it (scopes.js moduleForPath()), so every member with
 *          Pantry access - the wall tablet's member account included - can
 *          dump. The route parses the P6 header itself (width, height, the
 *          255 maxval, the pixel bytes) and answers the standard 400 when the
 *          body is empty or no P6 frame; a body over BODY_LIMIT is refused by
 *          express.raw itself. The data directory keeps the latest MAX_FRAMES
 *          dumps and deletes the older ones - a field session dumps a handful
 *          of frames, and the disk is not a photo archive.
 */
// @ts-expect-error express 5 ships no type declarations (TS7016); new code type-checks clean
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import * as db from '../db.js';
import { createLogger } from '../logger.js';

const router = express.Router();
const log = createLogger('PantryScanFrame');

/** The file names: `pantry-scan-frame-<n>.ppm`, n counting up from what the
 *  directory already holds (a restart continues the run, never overwrites). */
export const FRAME_PREFIX = 'pantry-scan-frame-';
export const FRAME_EXT = '.ppm';

/** The directory keeps this many dumps at most; older ones go. */
export const MAX_FRAMES = 12;

/** A 1920x1080 frame is ~6 MB of pixels; 32mb covers a 4K frame with room. */
export const BODY_LIMIT = '32mb';

/** The directory the database lives in - where the dumps go.
 *  `null` on an in-memory database: the dump is parsed, nothing is stored. */
function dataDir() {
  const dbPath = db.getPath();
  if (!dbPath || dbPath === ':memory:') return null;
  return path.dirname(path.resolve(dbPath));
}

/**
 * The P6 header: `P6`, width, height, maxval 255, one whitespace, then the
 * binary RGB pixels. Parsed by hand - the whitespace and comment rules of the
 * PNM family are a handful of lines, and a strict parse here means the probe
 * never meets a frame the route itself could not read. `null` when the body
 * is no P6 frame.
 * @param {Buffer} buf
 */
export function parseP6Header(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] !== 0x50 /* P */ || buf[1] !== 0x36 /* 6 */) return null;
  let i = 2;
  const nums = [];
  while (nums.length < 3 && i < buf.length) {
    const b = buf[i];
    // Whitespace between the tokens; '#' starts a comment line (PNM family).
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) { i += 1; continue; }
    if (b === 0x23) { while (i < buf.length && buf[i] !== 0x0a) i += 1; continue; }
    let j = i;
    while (j < buf.length && buf[j] >= 0x30 && buf[j] <= 0x39) j += 1;
    if (j === i) return null; // a token that starts with no digit: not our header
    nums.push(Number(buf.subarray(i, j).toString('ascii')));
    i = j;
  }
  if (nums.length < 3) return null;
  const [width, height, maxval] = nums;
  if (!(width > 0 && height > 0 && maxval === 255)) return null;
  // The raster starts at the first byte that is no whitespace and no comment:
  // a comment may sit between maxval and the pixels (the PNM family allows
  // comments wherever whitespace may), and the offset must land on the pixels
  // or the probe reads header bytes as colour.
  while (i < buf.length) {
    const b = buf[i];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) { i += 1; continue; }
    if (b === 0x23) { while (i < buf.length && buf[i] !== 0x0a) i += 1; continue; }
    break;
  }
  return { width, height, pixels: width * height, offset: i };
}

/** The next file name: the counter continues past what the directory holds. */
let seq = 0;
let seqReady = false;
function nextFrameName(dir) {
  if (!seqReady) {
    seqReady = true;
    try {
      for (const name of fs.readdirSync(dir)) {
        const m = new RegExp(`^${FRAME_PREFIX}(\\d+)\\${FRAME_EXT.slice(1)}$`).exec(name);
        if (m) seq = Math.max(seq, Number(m[1]));
      }
    } catch { /* a fresh directory holds nothing */ }
  }
  seq += 1;
  return `${FRAME_PREFIX}${seq}${FRAME_EXT}`;
}

/** Past MAX_FRAMES the oldest dumps go - newest by mtime first. */
function pruneFrames(dir) {
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.startsWith(FRAME_PREFIX) && name.endsWith(FRAME_EXT));
  } catch {
    return;
  }
  if (names.length <= MAX_FRAMES) return;
  const aged = names.map((name) => {
    try { return { name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }; } catch { return { name, mtime: 0 }; }
  });
  aged.sort((a, b) => b.mtime - a.mtime);
  for (const { name } of aged.slice(MAX_FRAMES)) {
    try { fs.unlinkSync(path.join(dir, name)); } catch { /* best effort */ }
  }
}

router.post('/', express.raw({ type: ['application/x-ppm', 'application/octet-stream'], limit: BODY_LIMIT }), (/** @type {any} */ req, /** @type {any} */ res) => {
  const buf = Buffer.isBuffer(req.body) ? req.body : null;
  if (!buf || buf.length === 0) {
    return res.status(400).json({ error: 'No frame.', code: 400 });
  }
  const parsed = parseP6Header(buf);
  if (!parsed || parsed.offset + parsed.pixels * 3 > buf.length) {
    return res.status(400).json({ error: 'Not a P6 frame.', code: 400 });
  }
  const dir = dataDir();
  if (!dir) {
    // In-memory database: the frame parsed, nowhere to keep it.
    log.info('scan frame dumped', { user: req.authUserId ?? null, w: parsed.width, h: parsed.height, stored: false });
    return res.json({ data: { file: null, width: parsed.width, height: parsed.height, bytes: parsed.pixels * 3 } });
  }
  const name = nextFrameName(dir);
  try {
    fs.writeFileSync(path.join(dir, name), buf);
    pruneFrames(dir);
  } catch (err) {
    // A full disk must not turn a dump into a 500 the modal could care about
    // (the dump is fire-and-forget; the session log says it happened).
    const e = /** @type {{ message?: string } | undefined} */ (err);
    log.warn('frame write failed', { error: String(e?.message ?? err) });
    return res.status(500).json({ error: 'Frame write failed.', code: 500 });
  }
  log.info('scan frame dumped', { user: req.authUserId ?? null, file: name, w: parsed.width, h: parsed.height });
  res.json({ data: { file: name, width: parsed.width, height: parsed.height, bytes: parsed.pixels * 3 } });
});

export const __test = { FRAME_PREFIX, FRAME_EXT, MAX_FRAMES, BODY_LIMIT, dataDir, parseP6Header };
export default router;