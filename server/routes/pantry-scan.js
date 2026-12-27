/**
 * Module: Pantry barcode-scan settings
 * Purpose: the settings the "Add from Barcode" modal on the Pantry page reads
 *          (public/pages/pantry/barcode-scan.ts, module folder
 *          modules/pantry-scan): the name template the prefilled item name is
 *          built from, and the camera facing the modal opens with. Two values
 *          in `sync_config`, stored and read the way the screensaver keeps its
 *          Immich settings: the route is the only reader, the household admin
 *          the only writer.
 *
 *          GET is open to every member with access to the Pantry module - the
 *          scan modal runs on the Pantry page, and the first path segment names
 *          the module for the gate in front of it (scopes.js `moduleForPath()`),
 *          so no middleware of its own. PUT sits behind `requireAdmin` like the
 *          screensaver's: the settings sheet is the household section, and a
 *          member who can scan does not get to rename for everyone. The flip
 *          button in the scan modal PUTs the facing through the same door - a
 *          member's flip works on the spot and is kept for the session; only
 *          an admin's flip survives the next open.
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

/** The camera facing of the scan modal, in its own `sync_config` key. */
export const FACING_KEY = 'pantry_scan_facing';

/** What an install without a stored template scans with. */
export const DEFAULT_TEMPLATE = '{brand} - {item}';

/**
 * What a fresh install scans with: the back camera. The wall tablet and every
 * phone hold a `user` facing camera too, but "the barcode in front of the
 * camera" is the back one - the flip in the scan modal is the exception, and
 * it is stored here once flipped.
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

function readFacing() {
  const stored = db.get().prepare('SELECT value FROM sync_config WHERE key = ?').get(FACING_KEY)?.value;
  const facing = String(stored ?? '').trim();
  return SCAN_FACINGS.includes(facing) ? facing : DEFAULT_FACING;
}

/**
 * @param {string} facing
 */
function writeFacing(facing) {
  db.get().prepare(`INSERT INTO sync_config (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value,
    updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`).run(FACING_KEY, facing);
}

// validateRequest() (#2810) resolves `router.get('/')` under the mount to the
// bare path: openApiPath() folds the trailing slash away, so the documented
// `/api/v1/pantry/scan-settings` is the operation both routes answer.
router.get('/', validateRequest(), (/** @type {unknown} */ _req, /** @type {any} */ res) => {
  res.json({ data: { template: readTemplate(), facing: readFacing() } });
});

// Behind requireAdmin before validateRequest(), as the screensaver's PUT: a
// member gets the 403 of the gate, never a 400 that names fields.
router.put('/', requireAdmin, validateRequest(), (/** @type {any} */ req, /** @type {any} */ res) => {
  // PARTIAL: the settings sheet sends the template, the scan modal's flip
  // sends the facing. Each field is written only when the body carries it -
  // a missing `template` must not read as `""` and reset the default over
  // what the admin stored.
  const body = req.body ?? {};
  if (typeof body.template === 'string') {
    writeTemplate(body.template.trim().slice(0, MAX_TEMPLATE_LENGTH));
  }
  if (SCAN_FACINGS.includes(body.facing)) {
    writeFacing(body.facing);
  }
  // The effective values back, not the raw ones: `""` stores empty and reads
  // the default, and the sheet should see what the scan modal will use.
  res.json({ data: { template: readTemplate(), facing: readFacing() } });
});

export const __test = {
  readTemplate, writeTemplate, TEMPLATE_KEY, DEFAULT_TEMPLATE, MAX_TEMPLATE_LENGTH,
  readFacing, writeFacing, FACING_KEY, DEFAULT_FACING, SCAN_FACINGS,
};
export default router;