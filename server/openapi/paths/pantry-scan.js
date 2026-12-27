import { op, jsonBody, withValidationRefusal } from '../helpers.js';

export function pantryScanPaths() {
  return {
    '/api/v1/pantry/scan-settings': {
      get: op({
        summary: 'Get pantry barcode-scan settings',
        tag: 'Pantry',
        description: 'The name template the Pantry page "Add from Barcode" modal prefills the item '
          + 'name with, and the variables it may hold (`{brand}`, `{item}`, `{quantity}`, '
          + '`{category}`). Readable by every member with access to the Pantry module: the scan '
          + 'modal runs on the Pantry page, and a member who scans reads the template with it.',
      }),
      put: withValidationRefusal(op({
        summary: 'Update pantry barcode-scan settings',
        tag: 'Pantry',
        admin: true,
        stateChanging: true,
        requestBody: jsonBody('#/components/schemas/PantryScanSettingsInput'),
        description: 'Stores the template, trimmed. A missing body, a body that is no object and a '
          + '`template` that is not text or is longer than 200 characters answer 400 with '
          + '`reason: \'validation\'`. An empty template stores empty and reads back the default '
          + '`{brand} - {item}`; the answer always names the effective template.',
      })),
    },
    '/api/v1/pantry/scan-lookup/{code}': {
      get: op({
        summary: 'Look a barcode up on Open Food Facts',
        tag: 'Pantry',
        description: 'Proxies the product answer of world.openfoodfacts.org for one barcode, '
          + 'because the app answers every page under CSP `connect-src \'self\'` and the scan '
          + 'modal cannot fetch the site cross-origin. The JSON passes through as-is: a code '
          + 'OFF knows answers `status: 1` with the requested product fields, an unknown one '
          + '`status: 0`. A failing upstream (or its timeout) answers 502; the modal reads '
          + 'anything that is not `status: 1` as "fill in by hand". The 30-day cache lives in '
          + 'the modal, this route stores nothing.',
        params: [
          {
            name: 'code',
            in: 'path',
            required: true,
            description: 'A barcode: 6 to 14 digits (EAN-8/13, UPC-A). Anything else answers '
              + '400 with `reason: \'validation\'`.',
            schema: { type: 'string', pattern: '^[0-9]{6,14}$' },
          },
          {
            name: 'lc',
            in: 'query',
            required: false,
            description: 'Language tag of the localized name OFF returns (lowercase letters, '
              + 'digits and hyphens, at most 8 characters; anything else is dropped).',
            schema: { type: 'string' },
          },
        ],
      }),
    },
  };
}