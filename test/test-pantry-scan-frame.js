/**
 * Test: Pantry - scan frame dump (routes/pantry-scan-frame.js)
 * Purpose: the field case the session log cannot answer - the wall iPad
 *        finds nothing while the phone scans the same barcode - so the scan
 *        modal posts the exact ImageData it handed to readBarcodes as a raw
 *        P6 PPM here and the data directory keeps the evidence: one file
 *        per dump (`pantry-scan-frame-<n>.ppm`), the latest MAX_FRAMES of
 *        them. Every member with Pantry access may dump - the gate is the
 *        scan-settings one, not an admin wall. An empty body, a body that is
 *        no P6 frame, a frame whose pixel bytes do not fit and a content
 *        type express.raw does not read all answer 400; an in-memory
 *        database parses the frame and stores nothing.
 * Run: node --test test/test-pantry-scan-frame.js
 *
 * A FILE database, unlike the settings suite: the route's whole job is the
 * files next to the database, and `:memory:` has no directory to put them in.
 * The global parsers sit in front of the mount exactly as server/index.js
 * arranges them, so the test proves express.raw survives them.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuvomi-frame-'));
process.env.DB_PATH = path.join(dir, 'frame.db');

import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error express 5 ships no type declarations (TS7016)
import express from 'express';

const dbmod = await import('../server/db.js');
const { default: pantryScanFrameRouter, __test } = await import('../server/routes/pantry-scan-frame.js');
const { defaultEmptyBody } = await import('../server/middleware/empty-body.js');
const { createErrorHandler } = await import('../server/middleware/error-handler.js');
const db = dbmod.get();

const ADMIN = db.prepare(`
  INSERT INTO users (username, display_name, password_hash, role)
  VALUES ('boss', 'Boss', 'x', 'admin')
`).run().lastInsertRowid;
const MEMBER = db.prepare(`
  INSERT INTO users (username, display_name, password_hash, role)
  VALUES ('wall', 'Wand', 'x', 'member')
`).run().lastInsertRowid;

/** Who dumps: MEMBER is the wall tablet, ADMIN the phone. */
let asUser = MEMBER;

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(defaultEmptyBody);
app.use((/** @type {any} */ req, /** @type {any} */ _res, /** @type {any} */ next) => {
  req.authUserId = asUser;
  req.authRole = db.prepare('SELECT role FROM users WHERE id = ?').get(asUser).role;
  req.session = { userId: asUser, role: req.authRole };
  next();
});
// At its real spot (server/index.js): before the pantry router.
app.use('/api/v1/pantry/scan-frame', pantryScanFrameRouter);
app.use(createErrorHandler({ warn: () => {}, error: () => {} }));
const server = app.listen(0, '127.0.0.1');
const baseUrl = await new Promise((r) => server.on('listening', () => r(`http://127.0.0.1:${server.address().port}`)));
test.after(() => {
  server.close();
  try { dbmod.closeForShutdown(1000); } catch { /* the handle goes with the process */ }
  // Windows holds the temp directory until the sqlite handles are gone; the
  // retries outlast them, and a leftover costs nothing (mkdtemp names it).
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
});

const PATH = '/api/v1/pantry/scan-frame';

/** A valid P6 frame: header, then w*h*3 pixels of one grey value. */
const ppm = (w, h, fill = 0x40) => Buffer.concat([
  Buffer.from(`P6\n${w} ${h}\n255\n`, 'ascii'),
  Buffer.alloc(w * h * 3, fill),
]);

const call = async (body, type = 'application/x-ppm', opts = {}) => {
  const res = await fetch(`${baseUrl}${PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': type, ...opts.headers },
    body,
    ...opts,
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
};

const dumps = () => fs.readdirSync(dir).filter((n) => n.startsWith(__test.FRAME_PREFIX) && n.endsWith(__test.FRAME_EXT)).sort();

test('dataDir: the frames go into the directory the database lives in', () => {
  assert.equal(__test.dataDir(), fs.realpathSync(path.resolve(dir)));
});

test('The P6 header parse: magic, whitespace, comments, maxval and the pixel offset', () => {
  const good = __test.parseP6Header(ppm(4, 3));
  assert.deepEqual({ w: good.width, h: good.height, pixels: good.pixels, offset: good.offset }, { w: 4, h: 3, pixels: 12, offset: 11 });
  // Comments and tabs are the PNM family's - even after maxval; the offset
  // still lands on the pixels.
  const chatty = Buffer.from(`P6 # a comment\n4\t3\n255 # another\n` + 'x'.repeat(36), 'ascii');
  assert.equal(__test.parseP6Header(chatty).offset, Buffer.byteLength(`P6 # a comment\n4\t3\n255 # another\n`));
  assert.equal(__test.parseP6Header(Buffer.from('P5\n4 3\n255\n')), null, 'P5 is not the binary one');
  assert.equal(__test.parseP6Header(Buffer.from('P6\n0 3\n255\nxxxxxx')), null, 'a zero width is no frame');
  assert.equal(__test.parseP6Header(Buffer.from('P6\n4 3\n254\nxxxxxx')), null, 'only maxval 255');
  assert.equal(__test.parseP6Header(Buffer.from('P6\n4 x\n255\nxxxxxx')), null, 'a token with no digit');
  assert.equal(__test.parseP6Header(Buffer.from('P6\n4 3\n')), null, 'a header that never ends');
});

test('A dump lands as one file, named by the counter, with the frame back on disk', async () => {
  const frame = ppm(8, 6, 0x77);
  const r = await call(frame);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data, { file: 'pantry-scan-frame-1.ppm', width: 8, height: 6, bytes: 8 * 6 * 3 });
  assert.deepEqual(dumps(), ['pantry-scan-frame-1.ppm']);
  assert.ok(fs.readFileSync(path.join(dir, 'pantry-scan-frame-1.ppm')).equals(frame), 'the bytes are the frame');
});

test('The counter runs up: the next dump is the next file, from the admin too', async () => {
  asUser = ADMIN;
  const r = await call(ppm(2, 2));
  assert.equal(r.status, 200);
  assert.equal(r.body.data.file, 'pantry-scan-frame-2.ppm');
  assert.equal(dumps().length, 2);
  asUser = MEMBER;
});

test('Refusals: no frame, a foreign body, a header over its pixels and an unread content type all answer 400', async () => {
  const before = dumps().length;
  const empty = await call(Buffer.alloc(0));
  assert.equal(empty.status, 400);
  const foreign = await call(Buffer.from('hello wall tablet, how are you', 'ascii'));
  assert.equal(foreign.status, 400);
  const short = await call(Buffer.concat([Buffer.from('P6\n100 100\n255\n', 'ascii'), Buffer.alloc(30, 1)]));
  assert.equal(short.status, 400, '100x100 pixels do not fit in 30 bytes');
  const plain = await call(ppm(3, 3), 'text/plain');
  assert.equal(plain.status, 400, 'express.raw does not read text/plain');
  // The octet-stream type the rawPost default carries is read, though.
  const octets = await call(ppm(3, 3), 'application/octet-stream');
  assert.equal(octets.status, 200);
  assert.equal(dumps().length, before + 1);
});

test('Pruning: the directory keeps the latest MAX_FRAMES and the counter continues past them', async () => {
  // Frames 1..15 as if they had been dumped earlier - the oldest by mtime.
  const base = Date.now() - 60_000;
  for (let n = 1; n <= 15; n += 1) {
    const name = path.join(dir, `pantry-scan-frame-${n}.ppm`);
    fs.writeFileSync(name, ppm(2, 2));
    const at = new Date(base + n * 1000);
    fs.utimesSync(name, at, at);
  }
  // A file that is no frame dump must not count toward the cap.
  fs.writeFileSync(path.join(dir, 'pantry-scan-frame-notes.txt'), 'x');
  const r = await call(ppm(2, 2));
  assert.equal(r.status, 200);
  const kept = dumps();
  assert.equal(kept.length, __test.MAX_FRAMES, 'the cap holds');
  assert.equal(kept.includes(r.body.data.file), true, 'the fresh dump is among them');
  assert.equal(kept.includes('pantry-scan-frame-notes.txt'), false, 'the filter only sees frames');
  assert.equal(kept.includes('pantry-scan-frame-1.ppm'), false, 'the oldest went');
  assert.equal(kept.includes('pantry-scan-frame-15.ppm'), true, 'the newest of the old ones stayed');
});