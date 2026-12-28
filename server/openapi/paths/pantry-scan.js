import { op, jsonBody, withValidationRefusal } from '../helpers.js';

export function pantryScanPaths() {
  return {
    '/api/v1/pantry/scan-settings': {
      get: op({
        summary: 'Get pantry barcode-scan settings',
        tag: 'Pantry',
        description: 'The name template the Pantry page "Add from Barcode" modal prefills the item '
          + 'name with, and the variables it may hold (`{brand}`, `{item}`, `{quantity}`, '
          + '`{category}`), plus the camera facing the modal opens with (`environment` or `user`). '
          + 'The template is the household\'s; the facing is the reading account\'s own - its '
          + 'personal value when it flipped, the household row when it never did, `environment` '
          + 'when neither is set. Readable by every member with access to the Pantry module: the '
          + 'scan modal runs on the Pantry page, and a member who scans reads the settings with it.',
      }),
      put: withValidationRefusal(op({
        summary: 'Update pantry barcode-scan settings',
        tag: 'Pantry',
        admin: true,
        stateChanging: true,
        requestBody: jsonBody('#/components/schemas/PantryScanSettingsInput'),
        description: 'Partial: `template` and `facing` are each written only when the body carries '
          + 'them - the settings sheet sends the template, the scan modal\'s camera flip sends the '
          + 'facing, and the two have different scopes: the facing lands on the CALLER\'s personal '
          + 'key (the flip survives the next open per account, the wall tablet\'s member account '
          + 'included), the template is the household\'s. The gate splits by field: a facing-only '
          + 'body is written by every member, while a body that carries `template` - alone or with '
          + 'a facing - is refused with 403 unless the caller is an admin, whole rather than '
          + 'half-written. The template is stored trimmed; a missing body, a body that is no '
          + 'object, a `template` that is not text or is longer than 200 characters and a `facing` '
          + 'outside `environment`/`user` answer 400 with `reason: \'validation\'`. An empty '
          + 'template stores empty and reads back the default `{brand} - {item}`; the answer '
          + 'always names the effective values for the caller.',
      })),
    },
    '/api/v1/pantry/scan-diagnostics': {
      post: withValidationRefusal(op({
        summary: 'Report pantry barcode-scan session diagnostics',
        tag: 'Pantry',
        stateChanging: true,
        requestBody: jsonBody('#/components/schemas/PantryScanDiagnosticsInput'),
        description: 'The scan modal buffers what happened in a session - camera, decoder, '
          + 'frames, errors - and posts the buffer here when the session ends: the decoder '
          + 'goes down, a code is confirmed, the dialog closes. The wall iPad kiosk cannot '
          + 'open a console, so the server\'s disk is the console: one JSON line per flush '
          + 'in `pantry-scan-diagnostics.log` in the data directory, a mirror line in the '
          + 'server log, rotated at 2 MB. Every member with Pantry access may report - the '
          + 'wall tablet scans with a member account. A body that is no object, a `reason` '
          + 'outside the four flush causes, missing `events` and an events array over the '
          + 'cap answer 400 with `reason: \'validation\'`.',
      })),
    },
    '/api/v1/pantry/scan-frame': {
      post: op({
        summary: 'Dump one pantry barcode-scan camera frame',
        tag: 'Pantry',
        stateChanging: true,
        requestBody: {
          required: true,
          description: 'Raw P6 (binary RGB) PPM: the exact ImageData the scan modal handed to the '
            + 'decoder. A PPM is the one image format the frame-dump probe decodes offline.',
          content: {
            'application/x-ppm': {
              schema: { type: 'string', format: 'binary' },
            },
            'application/octet-stream': {
              schema: { type: 'string', format: 'binary' },
            },
          },
        },
        description: 'The field case the session log cannot answer: the wall iPad finds nothing '
          + 'while the phone scans the same barcode - the log says the decoder ran, not what it '
          + 'saw. The modal encodes the frame it handed to `readBarcodes` as raw P6 PPM and posts '
          + 'it here; the data directory keeps the latest 12 dumps (`pantry-scan-frame-<n>.ppm`) '
          + 'and deletes the older ones. The dump fires from the panel\'s button, the first decode '
          + 'of a session and the give-up. Every member with Pantry access may dump - the gate is '
          + 'the scan-settings one. An empty body, a body that is no P6 frame, a frame whose pixel '
          + 'bytes do not fit and a body over 32 MB answer 400 (express.raw refuses the last one); '
          + 'an in-memory database parses the frame and stores nothing.',
        responses: {
          200: { description: 'Frame stored (or parsed, on an in-memory database); `data.file` names it' },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          500: { $ref: '#/components/responses/InternalServerError' },
        },
      }),
    },
    '/api/v1/pantry/scan-pool': {
      get: op({
        summary: 'Get the pantry barcode-scan template pool',
        tag: 'Pantry',
        description: 'The HRI digit templates the phones seeded: `pantry-scan-pool.json` in '
          + 'the data directory, one 560-number template per digit seen so far. The '
          + 'give-up path of the scan modal reads it to classify the kiosk\'s own HRI '
          + 'digits when its camera cannot focus the bars close enough. A missing or '
          + 'corrupt file answers `{}` - the modal degrades to the manual fallback. '
          + 'Readable by every member with access to the Pantry module.',
      }),
      post: withValidationRefusal(op({
        summary: 'Seed the pantry barcode-scan template pool',
        tag: 'Pantry',
        stateChanging: true,
        requestBody: jsonBody('#/components/schemas/PantryScanPoolInput'),
        description: 'On every confirmed 13-digit code the scan modal harvests the frame\'s '
          + 'HRI glyph templates - labeled by the code zxing just proved - and posts them '
          + 'here; best fill per digit wins, a sharper glyph replaces a weaker stored one. '
          + 'Every member with Pantry access may seed; the wall tablet consumes with a '
          + 'member account. A missing body, a body without `templates`, a `templates` '
          + 'that is no object, a key outside `0`-`9`, a `vec` that is not exactly 560 '
          + 'numbers and a `fill` outside 0..1 answer 400 with `reason: \'validation\'`.',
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