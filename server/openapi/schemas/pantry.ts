/**
 * Module: OpenAPI component schemas - pantry (#3346)
 * Purpose: the response schema of GET /api/v1/pantry (the request schemas of
 *          the other pantry operations live inline in
 *          server/openapi/paths/pantry.js) - until now the list answer had
 *          no 200 schema at all.
 */

/**
 * One pantry item (a batch) as GET /pantry and every write answer it
 * (server/routes/pantry.js, `getItem()`/`loadItems()`). `min_quantity` is
 * always its product's (#1448 step 3, deprecated - see the operation),
 * `location_name`/`location_icon` only on the list answer's join, null
 * without a location.
 */
const PANTRY_ITEM = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    name: { type: 'string' },
    quantity: { type: 'number' },
    unit: { type: 'string' },
    location_id: { type: ['integer', 'null'] },
    location_name: { type: ['string', 'null'] },
    location_icon: { type: ['string', 'null'] },
    category: { type: 'string' },
    expires_on: { type: ['string', 'null'], description: '`YYYY-MM-DD`, null without one.' },
    min_quantity: { type: ['number', 'null'], description: 'Deprecated, see the operation. The minimum of the product this item belongs to.' },
    notes: { type: ['string', 'null'] },
    created_by: { type: ['integer', 'null'], description: 'Null when the member who created it was later removed.' },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
    product_id: { type: ['integer', 'null'] },
    version: { type: 'integer', minimum: 1, description: 'Bumped on every write to this batch; pass as `expected_version` on `PATCH /api/v1/pantry/{itemId}` to refuse stale writes.' },
  },
  required: [
    'id', 'name', 'quantity', 'unit', 'location_id', 'location_name', 'location_icon',
    'category', 'expires_on', 'min_quantity', 'notes', 'created_by', 'created_at', 'updated_at', 'product_id', 'version',
  ],
};

/** A household product (`loadProducts()`), see the operation for the fields' meaning. */
const PANTRY_PRODUCT = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    name: { type: 'string' },
    unit: { type: 'string' },
    category: { type: 'string' },
    min_quantity: { type: ['number', 'null'] },
    batch_count: { type: 'integer' },
    total_quantity: { type: 'number' },
    match_count: { type: 'integer' },
  },
  required: ['id', 'name', 'unit', 'category', 'min_quantity', 'batch_count', 'total_quantity', 'match_count'],
};

const PANTRY_LOCATION = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    name: { type: 'string' },
    icon: { type: 'string' },
    sort_order: { type: 'integer' },
    created_at: { type: 'string' },
  },
  required: ['id', 'name', 'icon', 'sort_order', 'created_at'],
};

/** A shopping category, as read on `categories` (shared with Shopping). */
const PANTRY_CATEGORY = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    name: { type: 'string' },
    icon: { type: 'string' },
    sort_order: { type: 'integer' },
    created_at: { type: 'string' },
  },
  required: ['id', 'name', 'icon', 'sort_order', 'created_at'],
};

export const pantrySchemas = {
  // The product of `products` and of the answers of the product operations (#1448, step 5).
  PantryProduct: PANTRY_PRODUCT,
  PantryListResponse: {
    type: 'object',
    properties: {
      data: { type: 'array', items: PANTRY_ITEM },
      products: { type: 'array', items: PANTRY_PRODUCT },
      locations: { type: 'array', items: PANTRY_LOCATION },
      categories: { type: 'array', items: PANTRY_CATEGORY },
    },
    required: ['data', 'products', 'locations', 'categories'],
  },
  // The request schema of PUT /pantry/scan-settings, checked by
  // validateRequest() (#2810). The route holds no reason of its own - it trims
  // and stores what the schema let through - so the schema carries no
  // `x-reason` either, and a refusal is the standard `validation`. The PUT is
  // partial: the settings sheet sends `template`, the scan modal's camera flip
  // sends `facing`; a field the body omits keeps what is stored.
  PantryScanSettingsInput: {
    type: 'object',
    description: 'The settings of the Pantry barcode scan, stored as two values: the name '
      + 'template and the camera facing. A body may carry either, both, or neither.',
    properties: {
      template: {
        type: 'string',
        maxLength: 200,
        description: 'The name template the scan modal prefills with, at most 200 characters. '
          + 'Variables: `{brand}`, `{item}`, `{quantity}`, `{category}`; a brace the template '
          + 'engine does not know stays as typed. `""` restores the default `{brand} - {item}`.',
      },
      facing: {
        type: 'string',
        enum: ['environment', 'user'],
        description: 'The camera the scan modal opens with: `environment` (the back camera, '
          + 'the default) or `user` (the front one, for a device the scanner faces - the wall '
          + 'tablet). The flip button in the scan modal stores what it switched to, on the '
          + 'flipping account\'s own key: every account opens its scan with its own last flip.',
      },
    },
  },
  // The request schema of POST /pantry/scan-diagnostics, checked by
  // validateRequest() (#2810): one flush of the scan modal's session buffer.
  // The route writes the lines; the schema is the whole gate - a missing
  // reason or events, a reason outside the four flush causes and an events
  // array over the cap answer the standard `validation` 400. The events
  // themselves are the scanner's shape (a time offset, an event name,
  // whatever the event carries) and pass as objects.
  PantryScanDiagnosticsInput: {
    type: 'object',
    description: 'One flush of the Pantry barcode-scan session buffer: why the modal '
      + 'flushed and the events it carries, oldest first.',
    properties: {
      reason: {
        type: 'string',
        enum: ['camera-error', 'decoder-down', 'confirm', 'close'],
        description: 'Why the modal flushed: the camera could not start, the decoder went '
          + 'down (import, wasm, canvas or blank frames), a code was confirmed into the '
          + 'pantry, or the dialog closed.',
      },
      events: {
        type: 'array',
        maxItems: 500,
        description: 'The session\'s buffered events. Each is a small object: `t` (ms since '
          + 'the session opened), `e` (the event name) and whatever the event carries.',
        items: { type: 'object' },
      },
    },
    required: ['reason', 'events'],
  },
  // The request schema of POST /pantry/scan-pool, checked by
  // validateRequest(): the digit templates one confirmed 13-digit decode
  // harvested from its frame. Single-digit keys only, each a 560-number
  // zero-mean unit-rms ink vector and the fill that made the glyph eligible
  // (the merge rule keeps the best fill per digit). The route merges into
  // `pantry-scan-pool.json`; anything the schema refuses answers the standard
  // `validation` 400.
  PantryScanPoolInput: {
    type: 'object',
    description: 'Digit templates harvested from a confirmed 13-digit barcode: the HRI '
      + 'glyphs of the frame, labeled by the code itself.',
    properties: {
      templates: {
        type: 'object',
        description: 'One entry per digit seen: the keys are single digits `0`-`9`. '
          + 'A key outside `0`-`9` is refused with it - the route stores no other.',
        additionalProperties: false,
        patternProperties: {
          '^[0-9]$': {
            type: 'object',
            properties: {
              vec: {
                type: 'array',
                minItems: 560,
                maxItems: 560,
                items: { type: 'number' },
                description: 'The glyph: 560 numbers (20x28 ink accumulation, zero-mean '
                  + 'unit-rms normalized).',
              },
              fill: {
                type: 'number',
                minimum: 0,
                maximum: 1,
                description: 'The glyph\'s fill (ink density); the pool keeps the best fill '
                  + 'per digit.',
              },
            },
            required: ['vec', 'fill'],
          },
        },
      },
    },
    required: ['templates'],
  },
};
