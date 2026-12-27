/**
 * Test: Pantry - scan settings (routes/pantry-scan.js)
 * Purpose: the PUT gate splits by FIELD NAME. A facing-only PUT - the flip
 *        in the scan dialog, wall tablet with a member account - writes for
 *        every member and survives the next open, on the CALLER's own key
 *        (`pantry_scan_facing:user:<id>`; the field bug: the route-wide
 *        requireAdmin let the wall's flip evaporate). A body carrying
 *        `template` stays the admin's and is refused WHOLE for a member,
 *        not halved. The facing reads per account: its own key when set,
 *        the legacy household row when never set, `environment` when
 *        neither. Plus defaults, PARTIAL writes in both directions (the
 *        flip does not clobber the template, the sheet the facing) and
 *        validation behind the gate.
 * Run: node --test test/test-pantry-scan-settings.js
 */

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
process.env.DB_PATH = ':memory:';

import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error express 5 ships no type declarations (TS7016)
import express from 'express';

const dbmod = await import('../server/db.js');
const { default: pantryScanRouter } = await import('../server/routes/pantry-scan.js');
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

/** Who taps: switchable per test - MEMBER is the wall tablet, ADMIN the settings sheet. */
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
app.use('/api/v1/pantry/scan-settings', pantryScanRouter);
app.use(createErrorHandler({ warn: () => {}, error: () => {} }));
const server = app.listen(0, '127.0.0.1');
const baseUrl = await new Promise((r) => server.on('listening', () => r(`http://127.0.0.1:${server.address().port}`)));
test.after(() => server.close());

const PATH = '/api/v1/pantry/scan-settings';
const call = async (/** @type {string} */ method, /** @type {any} */ body = undefined) => {
  const res = await fetch(`${baseUrl}${PATH}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
};
const storedFacing = (/** @type {number | string} */ userId) =>
  db.prepare('SELECT value FROM sync_config WHERE key = ?').get(`pantry_scan_facing:user:${userId}`)?.value ?? null;
const storedHouseholdFacing = () =>
  db.prepare('SELECT value FROM sync_config WHERE key = ?').get('pantry_scan_facing')?.value ?? null;
const storedTemplate = () => db.prepare('SELECT value FROM sync_config WHERE key = ?').get('pantry_scan_template')?.value ?? null;

test('GET: fresh install reads defaults, as a member too', async () => {
  const r = await call('GET');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data, { template: '{brand} - {item}', facing: 'environment' });
});

test('The wall flip: member-PUT with facing alone writes, on its own key, and survives the next open', async () => {
  const r = await call('PUT', { facing: 'user' });
  assert.equal(r.status, 200, 'the facing gate lets members through');
  assert.deepEqual(r.body.data, { template: '{brand} - {item}', facing: 'user' });
  assert.equal(storedFacing(MEMBER), 'user', 'written to the member key in sync_config');
  assert.equal(storedHouseholdFacing(), null, 'the household row stays untouched');
  const back = await call('GET');
  assert.equal(back.body.data.facing, 'user', 'the next open comes back with user');
});

test('An account that never flipped reads environment, even with a flip on record elsewhere', async () => {
  asUser = ADMIN;
  const r = await call('GET');
  assert.equal(r.body.data.facing, 'environment', 'no personal key, no household row');
  asUser = MEMBER;
  const back = await call('GET');
  assert.equal(back.body.data.facing, 'user', 'the member key wins for the member');
});

test('Legacy household row: the pre-personal flip is the fallback for an account that never flipped', async () => {
  db.prepare(`INSERT INTO sync_config (key, value) VALUES ('pantry_scan_facing', 'user')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
  asUser = ADMIN;
  const r = await call('GET');
  assert.equal(r.body.data.facing, 'user', 'the household row falls back for the admin');
  const member = await call('GET');
  assert.equal(member.body.data.facing, 'user', 'the member keeps its own key, same value');
  asUser = MEMBER;
});

test('Facing is per account: the admin flips to environment, the member keeps user', async () => {
  asUser = ADMIN;
  const r = await call('PUT', { facing: 'environment' });
  assert.equal(r.status, 200);
  assert.equal(storedFacing(ADMIN), 'environment', 'the admin wrote its own key');
  assert.equal((await call('GET')).body.data.facing, 'environment');
  asUser = MEMBER;
  const back = await call('GET');
  assert.equal(back.body.data.facing, 'user', 'the member\'s flip is untouched');
});

test('Member-PUT with template alone: the whole 403, nothing written', async () => {
  const r = await call('PUT', { template: '{item}' });
  assert.equal(r.status, 403);
  assert.equal(r.body.reason, 'admin_required');
  assert.equal(storedTemplate(), null, 'no row created');
  assert.equal((await call('GET')).body.data.template, '{brand} - {item}');
});

test('Member-PUT mixed (template + facing): the whole block 403, the facing stays unwritten', async () => {
  const before = storedFacing(MEMBER);
  const r = await call('PUT', { template: '{item}', facing: 'environment' });
  assert.equal(r.status, 403);
  assert.equal(r.body.reason, 'admin_required');
  assert.equal(storedTemplate(), null);
  assert.equal(storedFacing(MEMBER), before, 'the facing in the same body is not halved');
});

test('Admin-PUT with template alone: writes the template, keeps the facing (PARTIAL)', async () => {
  asUser = ADMIN;
  const r = await call('PUT', { template: '  {brand}: {item}  ' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data, { template: '{brand}: {item}', facing: 'environment' }, 'trimmed, facing kept from the admin\'s own key');
  assert.equal(storedTemplate(), '{brand}: {item}');
  assert.equal(storedFacing(ADMIN), 'environment');
  asUser = MEMBER;
});

test('Validation behind the gate: member-PUT with a broken facing is 400, not 403', async () => {
  const r = await call('PUT', { facing: 'sideways' });
  assert.equal(r.status, 400);
  assert.equal(r.body.reason, 'validation');
  assert.equal(storedFacing(MEMBER), 'user', 'refused, not stored');
});

test('The member flips back and an empty body writes nothing', async () => {
  const r = await call('PUT', { facing: 'environment' });
  assert.equal(r.status, 200);
  assert.equal(storedFacing(MEMBER), 'environment');
  const none = await call('PUT', {});
  assert.equal(none.status, 200);
  assert.deepEqual(none.body.data, { template: '{brand}: {item}', facing: 'environment' });
});