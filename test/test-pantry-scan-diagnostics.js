/**
 * Test: Pantry - scan diagnostics (routes/pantry-scan-diagnostics.js)
 * Purpose: the wall iPad kiosk cannot open a console, so the scan modal
 *        posts its session buffer here and the disk is the console: one
 *        flush is one JSON line in `pantry-scan-diagnostics.log` in the
 *        data directory (at, user, reason, ua, events). Every member with
 *        Pantry access may report - the wall tablet scans with a member
 *        account, so the gate is the scan-settings one, not an admin wall.
 *        A body that is no object, a reason outside the four flush causes
 *        and a missing events array answer the standard validation 400;
 *        events over the cap are cut, never refused. Past MAX_FILE_BYTES
 *        the file rotates to '.1', one generation.
 * Run: node --test test/test-pantry-scan-diagnostics.js
 *
 * A FILE database, unlike the settings suite: the route's whole job is the
 * file next to the database, and `:memory:` has no directory to put it in.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuvomi-diag-'));
process.env.DB_PATH = path.join(dir, 'diag.db');

import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error express 5 ships no type declarations (TS7016)
import express from 'express';

const dbmod = await import('../server/db.js');
const { default: pantryScanDiagnosticsRouter, __test } = await import('../server/routes/pantry-scan-diagnostics.js');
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

/** Who reports: MEMBER is the wall tablet, ADMIN the phone. */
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
// At its real spot (server/index.js): validateRequest() reads the operation from the mount.
app.use('/api/v1/pantry/scan-diagnostics', pantryScanDiagnosticsRouter);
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

const PATH = '/api/v1/pantry/scan-diagnostics';
const file = path.join(dir, __test.DIAG_FILE);
const call = async (/** @type {any} */ body) => {
  const res = await fetch(`${baseUrl}${PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
};
const lines = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('dataDir: the file goes into the directory the database lives in', () => {
  assert.equal(__test.dataDir(), fs.realpathSync(path.resolve(dir)));
});

test('A flush lands as one JSON line in the data directory', async () => {
  const r = await call({ reason: 'close', events: [{ t: 0, e: 'open' }, { t: 12, e: 'camera' }] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data, { stored: 2 });
  const [entry] = lines();
  assert.equal(entry.reason, 'close');
  assert.equal(entry.user, MEMBER, 'the reporting account is on the line');
  assert.equal(typeof entry.at, 'string');
  assert.equal(typeof entry.ua, 'string');
  assert.equal(entry.events.length, 2);
  assert.equal(entry.events[0].e, 'open');
});

test('Appends: the next flush is the next line, from the admin too', async () => {
  asUser = ADMIN;
  const r = await call({ reason: 'decoder-down', events: [{ t: 30, e: 'giveup' }] });
  assert.equal(r.status, 200);
  const all = lines();
  assert.equal(all.length, 2, 'appended, not replaced');
  assert.equal(all[1].user, ADMIN);
  assert.equal(all[1].reason, 'decoder-down');
  asUser = MEMBER;
});

test('The cap is the schema\'s: at MAX_EVENTS it lands, over it the 400', async () => {
  const atCap = Array.from({ length: __test.MAX_EVENTS }, (/** @type {any} */ _v, i) => ({ t: i, e: 'x' }));
  const ok = await call({ reason: 'confirm', events: atCap });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.stored, __test.MAX_EVENTS);
  assert.equal(lines().at(-1).events.length, __test.MAX_EVENTS);
  const over = await call({ reason: 'confirm', events: [...atCap, { t: -1, e: 'x' }] });
  assert.equal(over.status, 400);
  assert.equal(over.body.reason, 'validation');
});

test('Validation behind the gate: a foreign reason, missing events and a non-object all answer 400', async () => {
  const before = lines().length;
  const foreign = await call({ reason: 'because', events: [] });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.body.reason, 'validation');
  const missing = await call({ reason: 'close' });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.reason, 'validation');
  const array = await call([]);
  assert.equal(array.status, 400);
  assert.equal(lines().length, before, 'nothing refused reached the file');
});

test('Rotation: past MAX_FILE_BYTES the file moves to .1 and the flush starts fresh', async () => {
  fs.writeFileSync(file, 'x'.repeat(__test.MAX_FILE_BYTES + 16));
  const r = await call({ reason: 'close', events: [{ t: 99, e: 'open' }] });
  assert.equal(r.status, 200);
  assert.equal(fs.existsSync(`${file}.1`), true, 'the full generation moved aside');
  assert.ok(fs.statSync(`${file}.1`).size > __test.MAX_FILE_BYTES);
  const [entry] = lines();
  assert.equal(entry.events.length, 1, 'the fresh file starts at the flush');
});