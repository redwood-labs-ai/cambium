/**
 * Auto-generate a human-readable schema description from a TypeBox/JSON Schema object.
 * Injected into the system prompt so the model knows the exact shape on the first try.
 */

// #347: `schemaPromptBlock` printed a field with an `enum` as its type only —
// the model never saw the allowed values and met them for the first time in
// an AJV error inside a repair prompt (Amazon Ergo Bedrock run: a schema with
// 11 enum fields, all 8 attempts failing validation on enum values, 71 errors
// across two fields inside array items; every first answer wrong until
// repaired, and the repair picks a value without the first call's context).
// The vocabulary is now printed with the field. Long lists are cut with a
// count so a 200-value enum can't bloat every prompt.
const MAX_ENUM_VALUES_SHOWN = 20;

/** Render one allowed value: bare tokens read cleanly in a prompt; anything
 *  holding spaces, commas, or quotes is JSON-quoted so the list stays
 *  unambiguous. */
function formatAllowedValue(v: any): string {
  if (typeof v === 'string' && /^[A-Za-z0-9_.\-]+$/.test(v)) return v;
  return JSON.stringify(v);
}

function formatAllowedValues(values: any[]): string {
  const shown = values.slice(0, MAX_ENUM_VALUES_SHOWN).map(formatAllowedValue).join(', ');
  const rest = values.length - Math.min(values.length, MAX_ENUM_VALUES_SHOWN);
  return rest > 0 ? `${shown}, and ${rest} more` : shown;
}

/** The `enum` / `const` on a schema node itself, as a one-element-or-more
 *  list of allowed values (empty when the node declares neither). */
function directAllowedValues(prop: any): any[] {
  if (!prop || typeof prop !== 'object') return [];
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return prop.enum;
  if (prop.const !== undefined) return [prop.const];
  return [];
}

/** #347: merge the allowed values across the non-null variants of an
 *  anyOf/oneOf — TypeBox compiles `Type.Union([Type.Literal(...), ...])` to
 *  `anyOf` of `const` variants, and a nullable enum arrives as
 *  `anyOf: [{type, enum}, {type: 'null'}]`. A union of enums is one list; a
 *  lone const is a one-value list. */
function allowedValuesFromVariants(variants: any[]): any[] {
  const values: any[] = [];
  for (const v of variants ?? []) {
    if (!v || v.type === 'null') continue;
    for (const cand of directAllowedValues(v)) {
      if (!values.some(x => JSON.stringify(x) === JSON.stringify(cand))) values.push(cand);
    }
  }
  return values;
}

function allowedSuffix(values: any[]): string {
  return values.length > 0 ? `, one of: ${formatAllowedValues(values)}` : '';
}

export function describeSchema(schema: any, indent = 0): string {
  const lines: string[] = [];
  const prefix = '  '.repeat(indent);

  if (schema.type === 'object' && schema.properties) {
    const required = new Set<string>(schema.required ?? []);

    for (const [key, prop] of Object.entries<any>(schema.properties)) {
      const req = required.has(key) ? 'required' : 'optional';
      const desc = describeField(key, prop, req, indent);
      lines.push(...desc);
    }
  }

  return lines.join('\n');
}

function describeField(key: string, prop: any, req: string, indent: number): string[] {
  const prefix = '  '.repeat(indent);
  const lines: string[] = [];

  if (prop.type === 'string') {
    lines.push(`${prefix}- ${key} (string, ${req}${allowedSuffix(directAllowedValues(prop))})`);
  } else if (prop.type === 'number') {
    lines.push(`${prefix}- ${key} (number, ${req}${allowedSuffix(directAllowedValues(prop))})`);
  } else if (prop.type === 'boolean') {
    lines.push(`${prefix}- ${key} (boolean, ${req}${allowedSuffix(directAllowedValues(prop))})`);
  } else if (prop.type === 'array') {
    const itemDesc = describeArrayItem(prop.items);
    lines.push(`${prefix}- ${key} (array, ${req}): ${itemDesc}`);

    // If items are objects, show their nested structure
    if (prop.items?.type === 'object' && prop.items.properties) {
      lines.push(`${prefix}  each item:`);
      const nested = describeSchema(prop.items, indent + 2);
      if (nested) lines.push(nested);
    }
  } else if (prop.type === 'object' && prop.properties) {
    // Nested fields route through describeSchema → describeField, so their
    // enums render there (#347); an enum on the object node itself is
    // pathological but cheap to honor.
    lines.push(`${prefix}- ${key} (object, ${req}${allowedSuffix(directAllowedValues(prop))}):`);
    const nested = describeSchema(prop, indent + 1);
    if (nested) lines.push(nested);
  } else if (Array.isArray(prop.type)) {
    // Union types like ["number", "null"]
    const types = prop.type.filter((t: string) => t !== 'null');
    const nullable = prop.type.includes('null') ? ', nullable' : '';
    lines.push(`${prefix}- ${key} (${types.join('|')}${nullable}, ${req}${allowedSuffix(directAllowedValues(prop))})`);
  } else if (prop.anyOf || prop.oneOf) {
    // Union via anyOf/oneOf (TypeBox Optional generates this)
    const variants = (prop.anyOf ?? prop.oneOf) as any[];
    const types = variants
      .map((v: any) => {
        if (v.type === 'null') return null;
        if (v.type) return v.type;
        if (v.const !== undefined) return JSON.stringify(v.const);
        return '?';
      })
      .filter(Boolean);
    // #347: the allowed values live ON the variants (a TypeBox Literal union
    // is `anyOf` of `const`s; a nullable enum is `anyOf: [{enum}, null]`).
    const values = allowedValuesFromVariants(variants);
    lines.push(`${prefix}- ${key} (${types.join('|')}, ${req}${allowedSuffix(values)})`);
  } else {
    lines.push(`${prefix}- ${key} (${prop.type ?? 'unknown'}, ${req})`);
  }

  return lines;
}

function describeArrayItem(items: any): string {
  if (!items) return 'any[]';
  if (items.type === 'string') return `each item is a string${allowedSuffix(directAllowedValues(items))}`;
  if (items.type === 'number') return `each item is a number${allowedSuffix(directAllowedValues(items))}`;
  if (items.type === 'object') return 'each item is an object (see below)';
  // #347: a scalar enum item declares its vocabulary right here — object
  // items recurse through describeSchema and render theirs there. Non-enum
  // schemas keep the exact pre-#347 rendering (boolean and anything else
  // fall through to the generic line, suffix empty).
  return `each item is ${items.type ?? 'unknown'}${allowedSuffix(directAllowedValues(items))}`;
}

/**
 * Walk an object schema and collect the additionalProperties state at every
 * object level. `undefined` = JSON Schema default (extras allowed); `false` =
 * closed; `true` = explicitly open. Paths are JSON-Pointer-ish ("/" = root,
 * "/metrics" = nested, "/items[]" = array item). Used by schemaPromptBlock
 * to tell the model the truth — the previous hard-coded "extras forbidden"
 * footer lied when a schema opted into open shape.
 */
export function collectAdditionalProperties(
  schema: any,
  path = '',
): Array<{ path: string; value: boolean | undefined }> {
  const out: Array<{ path: string; value: boolean | undefined }> = [];
  if (!schema || typeof schema !== 'object') return out;

  if (schema.type === 'object' && schema.properties) {
    out.push({ path: path || '/', value: schema.additionalProperties });
    for (const [k, p] of Object.entries<any>(schema.properties)) {
      out.push(...collectAdditionalProperties(p, `${path}/${k}`));
    }
  } else if (
    schema.type === 'object' &&
    (schema.patternProperties || schema.additionalProperties !== false)
  ) {
    // AUD-230-003: a properties-less "open map" node — TypeBox's
    // `Type.Record(...)` (compiles to `patternProperties`, no `properties`
    // key), or a hand-written `{ type: 'object', additionalProperties: true }`
    // — has the identical blind spot as the root-level case (AUD-230-001)
    // when it's buried inside an otherwise-closed schema: no `properties`
    // key means the old code never pushed an entry for it, so a genuinely
    // open nested level silently vanished from `objects[]` instead of
    // counting toward 'mixed'. Report it the same way a properties-bearing
    // node reports itself, just with nothing to recurse into. A properties-
    // less object that IS fully closed (`additionalProperties: false`, no
    // `patternProperties`) has nothing open to report and is correctly left
    // out, same as before.
    out.push({ path: path || '/', value: schema.additionalProperties });
  }
  if (schema.type === 'array' && schema.items) {
    out.push(...collectAdditionalProperties(schema.items, `${path}[]`));
  }
  // TypeBox Optional/Union wraps in anyOf/oneOf — descend without extending
  // the path since the variants share the same logical location.
  for (const key of ['anyOf', 'oneOf'] as const) {
    if (Array.isArray(schema[key])) {
      for (const v of schema[key]) {
        out.push(...collectAdditionalProperties(v, path));
      }
    }
  }
  return out;
}

export type AdditionalPropertiesState = 'closed' | 'open' | 'mixed';

/**
 * Classify a schema's additionalProperties across every object level into
 * the same three states `schemaPromptBlock`'s closing branches on below —
 * 'closed' (every level `additionalProperties: false`), 'open' (no level is
 * strict), or 'mixed' (some are, some aren't). Extracted so other
 * prompt-assembly call sites (OUTPUT_JSON_TEMPLATE, #230) can agree with the
 * SCHEMA block's judgment instead of re-deriving — and possibly
 * contradicting — it.
 *
 * AUD-230-001 named a properties-less "open map" at the ROOT — a
 * hand-written `{ type: 'object', additionalProperties: true }`, or
 * TypeBox's `Type.Record(...)` — collecting zero levels from
 * `collectAdditionalProperties` and silently classifying 'closed'.
 * AUD-230-003 found the same blind spot one level deeper: the identical
 * shape NESTED inside an otherwise-closed schema (`ToolScaffoldResult`'s
 * `input_schema.properties` / `output_schema.properties`, both
 * `Type.Record`-compiled dictionaries) was invisible to the walker at ANY
 * depth, not just the root — so a schema with real closed levels AND a
 * buried open map classified 'closed' instead of 'mixed', wrong at both
 * this function and `schemaPromptBlock`'s own SCHEMA-block rendering, which
 * calls `collectAdditionalProperties` directly. Both are now fixed at the
 * root cause: `collectAdditionalProperties` itself visits and reports a
 * properties-less object node (open map or `patternProperties` dict) at
 * every path, not only nodes that declare `properties`. That makes the
 * `objects.length === 0` branch below unreachable for any schema that
 * really does have something open to report — `collectAdditionalProperties`
 * no longer returns an empty array for one — so its own root-only
 * `isOpenMap` check is now live only for the two cases that were always
 * meant to fall through to 'closed': a non-object schema, or a genuinely
 * empty closed object (no `properties`, no `patternProperties`,
 * `additionalProperties: false`). Kept for that fallback rather than
 * removed, per the audit's own note that it's harmless to keep.
 */
export function additionalPropertiesState(
  schema: any,
): { state: AdditionalPropertiesState; openPaths: string[] } {
  const objects = collectAdditionalProperties(schema);
  if (objects.length === 0) {
    const isOpenMap =
      schema &&
      typeof schema === 'object' &&
      schema.type === 'object' &&
      schema.additionalProperties !== false;
    return isOpenMap ? { state: 'open', openPaths: [] } : { state: 'closed', openPaths: [] };
  }

  const closed = objects.filter(o => o.value === false);
  const openOrDefault = objects.filter(o => o.value !== false);

  if (openOrDefault.length === 0) return { state: 'closed', openPaths: [] };
  if (closed.length === 0) return { state: 'open', openPaths: [] };
  return { state: 'mixed', openPaths: openOrDefault.map(o => o.path) };
}

/**
 * Generate the full schema block for injection into a system prompt.
 *
 * The footer reflects what the schema actually says. A schema that opts into
 * `additionalProperties: true` (RED-211) gets a footer inviting the model to
 * add useful fields; a mixed schema enumerates which paths are open.
 */
export function schemaPromptBlock(schema: any): string {
  const desc = describeSchema(schema);
  const objects = collectAdditionalProperties(schema);

  let closing: string;
  if (objects.length === 0) {
    closing = '';
  } else {
    const { state, openPaths } = additionalPropertiesState(schema);

    if (state === 'closed') {
      closing = 'No extra keys. additionalProperties is false at every level.';
    } else if (state === 'open') {
      closing = 'Extra keys are allowed. Add fields the schema doesn\'t list if they are genuinely useful for the task.';
    } else {
      closing = `Extra keys allowed at: ${openPaths.join(', ')}. All other object levels are strict (additionalProperties: false).`;
    }
  }

  const parts = ['SCHEMA (output must match this structure exactly):', desc];
  if (closing) parts.push(closing);
  return parts.join('\n');
}
