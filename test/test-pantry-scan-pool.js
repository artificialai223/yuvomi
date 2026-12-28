/**
 * Test: Pantry - scan template pool (routes/pantry-scan-pool.js)
 * Purpose: the phone seeds, the kiosk reads. Every confirmed 13-digit EAN-13
 *        harvests the frame's HRI digit band and posts each glyph's 20x28
 *        template (560 floats) with its fill score; the route merges per digit
 *        - best fill wins - into `pantry-scan-pool.json` next to the database
 *        and the give-up pass classifies against it. The GET answers `{ data }`
 *        with the stored pool (missing file, corrupt JSON or `:memory:` all
 *        read as empty); the POST answers `{ data: { stored } }` with the digit
 *        keys it updated. A missing body, a body without `templates`, a template
 *        that is not a single digit, a vector that is not 560 numbers, a fill
 *        outside 0..1 or a non-object body answer 400; a `templates: {}` flush
 *        stores nothing.
 * Run: node --test test/test-pantry-scan-pool.js
 *
 * A FILE database, like the frame suite: the pool is a file next to the
 * database, and `:memory:` has no directory for it. The pool router sits in
 * front of the pantry router exactly as server/index.js arranges them.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuvomi-pool-'));
process.env.DB_PATH = path.join(dir, 'pool.db');

import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error express 5 ships no type declarations (TS7016)
import express from 'express';

const dbmod = await import('../server/db.js');
const { default: pantryScanPoolRouter, __test } = await import('../server/routes/pantry-scan-pool.js');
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

/** Who posts: MEMBER is the kiosk, ADMIN the phone - both may seed. */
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
app.use('/api/v1/pantry/scan-pool', pantryScanPoolRouter);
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

const PATH = '/api/v1/pantry/scan-pool';

/** The pool file's real path: the route exports the bare name, the data
 *  directory comes from the database beside it. */
const poolFile = path.join(dir, 'pantry-scan-pool.json');

/** A 560-float template vector: one value per cell, all finite. */
const vec = (fill = 1) => Array.from({ length: 560 }, () => fill);

const getPool = async () => {
  const res = await fetch(`${baseUrl}${PATH}`);
  const json = await res.json();
  return { status: res.status, pool: json.data };
};

const postPool = async (templates) => {
  const res = await fetch(`${baseUrl}${PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ templates }),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
};

/** A POST with no JSON body at all - the two ways a client arrives empty. */
const postRaw = (contentType) => fetch(`${baseUrl}${PATH}`, {
  method: 'POST',
  headers: { 'Content-Type': contentType },
  body: '',
});

test('dataDir: the pool goes into the directory the database lives in', () => {
  assert.equal(__test.dataDir(), fs.realpathSync(path.resolve(dir)));
  assert.equal(__test.POOL_FILE, 'pantry-scan-pool.json');
  assert.equal(poolFile, path.join(dir, __test.POOL_FILE));
  assert.equal(__test.VEC_LEN, 560);
});

test('A missing pool reads as empty: the kiosk boots before any phone seeded', async () => {
  const r = await getPool();
  assert.equal(r.status, 200);
  assert.deepEqual(r.pool, {});
});

test('A seed lands: the phone posts its glyphs, the file holds them, the GET reads them back', async () => {
  const r = await postPool({ '0': { vec: vec(0.5), fill: 0.5 }, '7': { vec: vec(0.9), fill: 0.9 } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data, { stored: ['0', '7'] });
  assert.ok(fs.existsSync(poolFile), 'the file stands next to the database');
  const back = await getPool();
  assert.deepEqual(Object.keys(back.pool).sort(), ['0', '7']);
  assert.equal(back.pool['0'].vec.length, 560);
  assert.equal(back.pool['0'].fill, 0.5);
  assert.equal(back.pool['7'].fill, 0.9);
});

test('The merge: a second seed updates the better fill and keeps the worse one', async () => {
  asUser = ADMIN; // the phone and the kiosk both seed
  const r = await postPool({ '0': { vec: vec(0.2), fill: 0.2 }, '7': { vec: vec(0.95), fill: 0.95 }, '3': { vec: vec(0.7), fill: 0.7 } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.stored, ['3', '7'], 'the better 7 and the new 3 went in');
  const back = await getPool();
  assert.deepEqual(Object.keys(back.pool).sort(), ['0', '3', '7']);
  assert.equal(back.pool['0'].fill, 0.5, 'the worse 0 lost');
  assert.equal(back.pool['7'].fill, 0.95, 'the better 7 won');
  assert.equal(back.pool['3'].fill, 0.7);
  asUser = MEMBER;
});

test('An empty harvest stores nothing: the checkerboard frame found no band', async () => {
  const r = await postPool({});
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data, { stored: [] });
  const back = await getPool();
  assert.deepEqual(Object.keys(back.pool).sort(), ['0', '3', '7'], 'the old pool survives an empty flush');
});

test('Refusals: a missing body, a foreign digit, a short vector, a NaN and a fill out of range all answer 400', async () => {
  const noBody = await postRaw('text/plain');
  assert.equal(noBody.status, 400, 'a body that is no JSON object');
  const empty = await postRaw('application/json');
  assert.equal(empty.status, 400, 'an empty JSON body carries no templates');
  const bare = await fetch(`${baseUrl}${PATH}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(bare.status, 400, 'a body without the templates key');
  const foreign = await postPool({ x: { vec: vec(), fill: 0.5 } });
  assert.equal(foreign.status, 400, 'a digit key is one 0-9');
  const short = await postPool({ '1': { vec: vec().slice(0, 559), fill: 0.5 } });
  assert.equal(short.status, 400, 'the vector is 20x28 = 560');
  const nan = await postPool({ '1': { vec: [...vec(), Number.NaN], fill: 0.5 } });
  assert.equal(nan.status, 400, 'a NaN vector is no template');
  const over = await postPool({ '1': { vec: vec(), fill: 1.5 } });
  assert.equal(over.status, 400, 'a fill above 1 is no score');
  const under = await postPool({ '1': { vec: vec(), fill: -0.5 } });
  assert.equal(under.status, 400, 'a fill below 0 is no score');
  const noVec = await postPool({ '1': { fill: 0.5 } });
  assert.equal(noVec.status, 400, 'a template without its vector');
  const back = await getPool();
  assert.deepEqual(Object.keys(back.pool).sort(), ['0', '3', '7'], 'none of them touched the pool');
});

test('A corrupt file reads as empty: the kiosk degrades instead of dying', async () => {
  fs.writeFileSync(poolFile, '{ not json');
  const r = await getPool();
  assert.equal(r.status, 200);
  assert.deepEqual(r.pool, {});
  // And a seed still writes over it.
  const s = await postPool({ '5': { vec: vec(), fill: 0.5 } });
  assert.equal(s.status, 200);
  assert.deepEqual(s.body.data.stored, ['5']);
});

test('A foreign key in the file is filtered on read: only digit entries with a 560-float vector survive', async () => {
  fs.writeFileSync(poolFile, JSON.stringify({
    '4': { vec: vec(0.6), fill: 0.6 },
    'x': { vec: vec(), fill: 0.9 },
    '9': { vec: [1, 2, 3], fill: 0.9 },
    '2': { fill: 0.9 },
  }));
  const r = await getPool();
  assert.deepEqual(Object.keys(r.pool).sort(), ['4'], 'the digit, the length and the vector all had to hold');
});