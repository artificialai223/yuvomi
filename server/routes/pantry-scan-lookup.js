/**
 * Module: Pantry barcode-scan — Open Food Facts lookup proxy
 * Purpose: the scan modal (public/pages/pantry/barcode-scan.ts) asks this
 *          route for a product instead of world.openfoodfacts.org directly,
 *          because the app answers every page under CSP `connect-src 'self'`
 *          (helmet, server/index.js): a cross-origin fetch from the page was
 *          refused before it left the browser. The server fetches the same
 *          URL the browser asked for and passes the JSON through as-is.
 *
 *          The gate is the one scan-settings has: mounted under /api/v1/
 *          pantry, the first segment names the module for the gate in front
 *          of it (scopes.js moduleForPath()), so every member with access to
 *          the Pantry module looks products up - the modal runs on the
 *          Pantry page.
 *
 *          Caching stays on the browser side: the modal keeps a 30-day
 *          localStorage cache per code, so this route answers every request
 *          it gets and stores nothing. A non-2xx upstream (or a timeout) is
 *          a 502; the modal reads any answer that is not `status: 1` as
 *          "fill in by hand", the two shapes it handles the same way.
 */
// @ts-expect-error express 5 ships no type declarations (TS7016); new code type-checks clean
import express from 'express';
import { validateRequest } from '../api/validate-request.ts';

const router = express.Router();

/** The fields the pantry needs from a product answer - the list the modal's
 *  OffProduct interface reads (barcode-scan.ts). Kept here because the URL
 *  is built here now. */
const OFF_FIELDS = 'code,product_name,generic_name,brands,quantity,best_before_date,categories_tags,image_front_small_url';

const UPSTREAM_TIMEOUT_MS = 8000;

router.get('/:code', validateRequest(), async (/** @type {any} */ req, /** @type {any} */ res) => {
  // 6 to 14 digits (EAN-8/13, UPC-A): the pattern of the schema of the
  // operation (#2810), checked before this handler runs - nothing else
  // reaches the upstream URL.
  const { code } = req.params;
  // `lc` asks OFF for the localized name; letters, a hyphen and digits only,
  // lowercase, so it cannot carry anything into the query string.
  const lc = String(req.query.lc ?? '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 8);
  const url = `https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=${OFF_FIELDS}`
    + (lc ? `&lc=${lc}` : '');
  try {
    const upstream = await fetch(url, {
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      // OFF asks lookups to name themselves rather than arrive as bare undici.
      headers: { 'User-Agent': 'Yuvomi (self-hosted family planner; pantry barcode-scan lookup)' },
    });
    if (!upstream.ok) {
      return res.status(502).json({ error: 'Lookup failed.', code: 502 });
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    // no-store like every media route: the answer sits behind the login, and
    // the 30-day cache the modal keeps is its own.
    res.setHeader('Cache-Control', 'no-store');
    // Native fetch delivers a web stream; buffer and send once (product
    // answers are a few KB).
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    // Timeout or network: the modal falls back to the manual form either way.
    res.status(502).json({ error: 'Lookup failed.', code: 502 });
  }
});

export default router;