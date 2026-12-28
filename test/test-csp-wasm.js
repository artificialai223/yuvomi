/**
 * Test: the app's Content-Security-Policy lets WebAssembly compile
 * Purpose: the field log of 2026-12-28 (wall iPad, v2.105.9) caught the
 *          barcode scan dying at prepare time: "Refused to create a
 *          WebAssembly object because 'unsafe-eval' or 'wasm-unsafe-eval'
 *          is not an allowed source of script in the following Content
 *          Security Policy directive: \"script-src 'self'\"". The camera
 *          was fine, the artifact was fine - helmet's script-src 'self'
 *          refused to compile zxing-cpp's wasm. The directive that
 *          unblocks it is 'wasm-unsafe-eval': it allows compiling a
 *          fetched wasm module and opens no eval for JavaScript. This
 *          file pins the directive on the REAL server's headers, and the
 *          other direction too: no blanket 'unsafe-eval'.
 * Run: node --test test/test-csp-wasm.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { startTestServer } from './server-ready.js';

const { baseUrl: BASE } = await startTestServer({
  name: 'csp-wasm',
  env: { SESSION_SECRET: 'test-csp-wasm-secret-min-32-characters' },
});

const CSP = (await fetch(`${BASE}/`)).headers.get('content-security-policy');

/**
 * The source list of one CSP directive.
 * @param {string | null} header
 * @param {string} name
 * @returns {string[] | null}
 */
function directive(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const [key, ...rest] = part.trim().split(/\s+/);
    if (key === name) return rest;
  }
  return null;
}

test('the app sends a Content-Security-Policy at all', () => {
  assert.ok(CSP, 'the shell answers with a Content-Security-Policy header');
});

test('script-src names wasm-unsafe-eval next to self', () => {
  const src = directive(CSP, 'script-src');
  assert.ok(src, 'the policy has a script-src directive');
  assert.ok(src.includes("'self'"), `script-src keeps 'self': ${src.join(' ')}`);
  assert.ok(src.includes("'wasm-unsafe-eval'"),
    `script-src allows wasm compilation (the wall iPad's prepare-error): ${src.join(' ')}`);
});

test('script-src stays short of a blanket unsafe-eval', () => {
  const src = directive(CSP, 'script-src') ?? [];
  assert.ok(!src.includes("'unsafe-eval'"),
    `wasm-unsafe-eval is not a licence for eval: ${src.join(' ')}`);
});