/**
 * Module: Pantry barcode-scan settings
 * Purpose: the name template the "Add from Barcode" modal on the Pantry page
 *          builds the prefilled item name from (public/pages/pantry/barcode-scan.ts,
 *          module folder modules/pantry-scan). One text value in `sync_config`,
 *          stored and read the way the screensaver keeps its Immich settings:
 *          the route is the only reader, the household admin the only writer.
 *
 *          GET is open to every member with access to the Pantry module - the
 *          scan modal runs on the Pantry page, and the first path segment names
 *          the module for the gate in front of it (scopes.js `moduleForPath()`),
 *          so no middleware of its own. PUT sits behind `requireAdmin` like the
 *          screensaver's: the settings sheet is the household section, and a
 *          member who can scan does not get to rename for everyone.
 *
 *          The template is text with the variables `{brand}`, `{item}`,
 *          `{quantity}` and `{category}`; what a variable names when the
 *          lookup cannot fill it is the modal's rule, not this route's - the
 *          route stores what the admin saved, trimmed, and reads the default
 *          back when nothing is stored.
 */
import express from 'express';
import * as db from '../db.js';
import { requireAdmin } from '../middleware/require-admin.js';
import { validateRequest } from '../api/validate-request.ts';

const router = express.Router();

/** The `sync_config` key; a bare key, the way the screensaver keeps immich_url. */
export const TEMPLATE_KEY = 'pantry_scan_template';

/** What an install without a stored template scans with. */
export const DEFAULT_TEMPLATE = '{brand} - {item}';

/** The product name a pantry item carries is held to 200 (server/api/formats.ts). */
export const MAX_TEMPLATE_LENGTH = 200;

function readTemplate() {
  const stored = db.get().prepare('SELECT value FROM sync_config WHERE key = ?').get(TEMPLATE_KEY)?.value;
  const template = String(stored ?? '').trim();
  return template || DEFAULT_TEMPLATE;
}

function writeTemplate(template) {
  db.get().prepare(`INSERT INTO sync_config (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value,
    updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`).run(TEMPLATE_KEY, template);
}

// validateRequest() (#2810) resolves `router.get('/')` under the mount to the
// bare path: openApiPath() folds the trailing slash away, so the documented
// `/api/v1/pantry/scan-settings` is the operation both routes answer.
router.get('/', validateRequest(), (_req, res) => {
  res.json({ data: { template: readTemplate() } });
});

// Behind requireAdmin before validateRequest(), as the screensaver's PUT: a
// member gets the 403 of the gate, never a 400 that names fields.
router.put('/', requireAdmin, validateRequest(), (req, res) => {
  const template = String(req.body?.template ?? '').trim().slice(0, MAX_TEMPLATE_LENGTH);
  writeTemplate(template);
  // The effective template back, not the raw one: `""` stores empty and reads
  // the default, and the sheet should see what the scan modal will use.
  res.json({ data: { template: readTemplate() } });
});

export const __test = { readTemplate, writeTemplate, TEMPLATE_KEY, DEFAULT_TEMPLATE, MAX_TEMPLATE_LENGTH };
export default router;