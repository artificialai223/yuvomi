/**
 * Module: Pantry barcode-scan settings
 * Purpose: the settings the "Add from Barcode" modal on the Pantry page reads
 *          (public/pages/pantry/barcode-scan.ts, module folder
 *          modules/pantry-scan): the name template the prefilled item name is
 *          built from, and the camera facing the modal opens with. Both live
 *          in `sync_config`, stored the way the screensaver keeps its Immich
 *          settings - the route is the only reader.
 *
 *          The two fields have different scopes. The template is the
 *          household's knob: the settings sheet is the household section, a
 *          member who can scan does not get to rename for everyone, and only
 *          an admin writes it. The facing is the account's own preference -
 *          the wall tablet scans with a member account and its flip must
 *          survive the next open - so it is stored per account as
 *          `pantry_scan_facing:user:<id>` (the personal scope the settings
 *          registry uses for dashboard and module order), read back as the
 *          personal value when set, the legacy household row
 *          `pantry_scan_facing` when the account never flipped, and
 *          `environment` when neither exists.
 *
 *          GET is open to every member with access to the Pantry module - the
 *          scan modal runs on the Pantry page, and the first path segment names
 *          the module for the gate in front of it (scopes.js `moduleForPath()`),
 *          so no middleware of its own. The PUT gate splits by FIELD, not by
 *          route: a facing-only PUT - the scan modal's flip - goes through for
 *          every member and writes their own key; a PUT that carries `template`
 *          sits behind the full `requireAdmin` (scoped tokens refused like
 *          everywhere), and a member's mixed body is refused whole rather than
 *          half-written.
 *
 *          The template is text with the variables `{brand}`, `{item}`,
 *          `{quantity}` and `{category}`; what a variable names when the
 *          lookup cannot fill it is the modal's rule, not this route's - the
 *          route stores what the admin saved, trimmed, and reads the default
 *          back when nothing is stored. The PUT is partial: each field is
 *          written only when the body carries it, so the flip (facing only)
 *          cannot clobber the template and the sheet (template only) cannot
 *          clobber the facing.
 */
// @ts-expect-error express 5 ships no type declarations (TS7016); new code type-checks clean
import express from 'express';
import * as db from '../db.js';
import { requireAdmin } from '../middleware/require-admin.js';
import { validateRequest } from '../api/validate-request.ts';

const router = express.Router();

/** The `sync_config` key; a bare key, the way the screensaver keeps immich_url. */
export const TEMPLATE_KEY = 'pantry_scan_template';

/**
 * The camera facing of the scan modal. The household row - kept because an
 * install that flipped before facing went personal still reads its flip back
 * as the fallback for every account.
 */
export const FACING_KEY = 'pantry_scan_facing';

/** What an install without a stored template scans with. */
export const DEFAULT_TEMPLATE = '{brand} - {item}';

/**
 * What a fresh install scans with: the back camera. The wall tablet and every
 * phone hold a `user` facing camera too, but "the barcode in front of the
 * camera" is the back one - the flip in the scan modal is the exception, and
 * each account's flip is stored on its own key.
 */
export const DEFAULT_FACING = 'environment';

/** The two values `pantry_scan_facing` takes; anything else is not stored. */
export const SCAN_FACINGS = ['environment', 'user'];

/** The product name a pantry item carries is held to 200 (server/api/formats.ts). */
export const MAX_TEMPLATE_LENGTH = 200;

function readTemplate() {
  const stored = db.get().prepare('SELECT value FROM sync_config WHERE key = ?').get(TEMPLATE_KEY)?.value;
  const template = String(stored ?? '').trim();
  return template || DEFAULT_TEMPLATE;
}

/**
 * @param {string} template
 */
function writeTemplate(template) {
  db.get().prepare(`INSERT INTO sync_config (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value,
    updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`).run(TEMPLATE_KEY, template);
}

/**
 * The personal key of an account's facing; the settings registry's shape.
 * The routes behind session auth always carry an id; `null` (writeFacing's
 * shape) reads as 0, the same the Number() below has always made of it.
 * @param {number | string | null} userId
 */
function facingKey(userId) {
  return `${FACING_KEY}:user:${Number(userId)}`;
}

/**
 * The facing an account's modal opens with: its own value when it flipped,
 * the household row when it never did (the pre-personal flip survives), and
 * the back camera when neither is set.
 * @param {number | null} userId
 */
function readFacing(userId) {
  const keys = userId == null ? [FACING_KEY] : [facingKey(userId), FACING_KEY];
  for (const key of keys) {
    const stored = db.get().prepare('SELECT value FROM sync_config WHERE key = ?').get(key)?.value;
    const facing = String(stored ?? '').trim();
    if (SCAN_FACINGS.includes(facing)) return facing;
  }
  return DEFAULT_FACING;
}

/**
 * Writes the facing on the account's own key - a flip never touches the
 * household row or another account's.
 * @param {string} facing
 * @param {number | null} userId
 */
function writeFacing(facing, userId) {
  db.get().prepare(`INSERT INTO sync_config (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value,
    updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`).run(facingKey(userId), facing);
}

// validateRequest() (#2810) resolves `router.get('/')` under the mount to the
// bare path: openApiPath() folds the trailing slash away, so the documented
// `/api/v1/pantry/scan-settings` is the operation both routes answer. The GET
// answers with the READING account's facing - the modal opens the way its own
// last flip left it.
router.get('/', validateRequest(), (/** @type {any} */ req, /** @type {any} */ res) => {
  res.json({ data: { template: readTemplate(), facing: readFacing(req.authUserId ?? null) } });
});

// The gate splits by field: only a PUT that carries `template` meets
// requireAdmin, before validateRequest(), as the screensaver's PUT - a member
// gets the 403 of the gate, never a 400 that names fields. A facing-only PUT
// (the scan modal's flip) passes for every member and lands on the caller's
// own key; the field-splitting is why a member's mixed body is refused whole:
// the gate sees the template and answers, nothing is written.
const requireAdminForTemplate = (/** @type {any} */ req, /** @type {any} */ res, /** @type {() => void} */ next) => {
  const body = req.body ?? {};
  if (typeof body.template === 'string') return requireAdmin(req, res, next);
  return next();
};

router.put('/', requireAdminForTemplate, validateRequest(), (/** @type {any} */ req, /** @type {any} */ res) => {
  // PARTIAL: the settings sheet sends the template, the scan modal's flip
  // sends the facing. Each field is written only when the body carries it -
  // a missing `template` must not read as `""` and reset the default over
  // what the admin stored. The facing lands on the CALLER's key.
  const body = req.body ?? {};
  const userId = req.authUserId ?? null;
  if (typeof body.template === 'string') {
    writeTemplate(body.template.trim().slice(0, MAX_TEMPLATE_LENGTH));
  }
  if (SCAN_FACINGS.includes(body.facing)) {
    writeFacing(body.facing, userId);
  }
  // The effective values back, not the raw ones: `""` stores empty and reads
  // the default, and the sheet should see what the scan modal will use.
  res.json({ data: { template: readTemplate(), facing: readFacing(userId) } });
});

export const __test = {
  readTemplate, writeTemplate, TEMPLATE_KEY, DEFAULT_TEMPLATE, MAX_TEMPLATE_LENGTH,
  readFacing, writeFacing, facingKey, FACING_KEY, DEFAULT_FACING, SCAN_FACINGS,
};
export default router;