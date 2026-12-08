// Mechanical repair: AJV errors that are provably safe to fix without a model.
//
// The validate→repair loop spends an LLM call per repair attempt, and models
// fix shape errors one at a time. Live on AAPL (run_20261104_150117_f20c11,
// 2026-11-04): the model wrote `technicalals` for `technicals` — a
// one-character typo — and burned both repair attempts converging one error
// per pass, dying with the typo still in the output.
//
// A misspelled object key is mechanically identifiable: the schema declares
// property Y (a `required` error names it missing), the object carries an
// undeclared key X (an `additionalProperties` error names it), and X is a
// near-miss spelling of Y. Renaming X to Y loses nothing: the value is
// re-validated against Y's schema on the next pass, and if it doesn't fit,
// the LLM repair takes over exactly as before. No fabrication, no deletion.
//
// Scope is deliberately narrow: only required-vs-extra pairs at the same
// instancePath, edit distance <= 2, keys >= 4 chars. Everything else stays
// on the LLM repair path.

export interface TypoRename {
  path: string;      // AJV instancePath of the object holding the key
  from: string;      // the undeclared key as written
  to: string;        // the declared property it renames to
  distance: number;  // Levenshtein distance between the two spellings
}

export interface MechanicalRepairResult {
  output: any;
  renames: TypoRename[];
}

function levenshtein(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

// AJV instancePath is a JSON pointer: '' is the root, '/a/b' nests two keys.
function navigate(root: any, instancePath: string): any {
  if (instancePath === '') return root;
  let node = root;
  for (const raw of instancePath.split('/').slice(1)) {
    const key = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
    if (node == null || typeof node !== 'object') return undefined;
    node = node[key];
  }
  return node;
}

export function mechanicalTypoRenames(
  parsed: any,
  errors: any[],
  maxDistance = 2,
): MechanicalRepairResult {
  if (parsed == null || typeof parsed !== 'object' || !errors?.length) {
    return { output: parsed, renames: [] };
  }

  // Group the two halves of the typo signature by the object they point at.
  const byPath = new Map<string, { extras: string[]; missing: string[] }>();
  for (const e of errors) {
    if (e.keyword === 'additionalProperties' && e.params?.additionalProperty) {
      const g = byPath.get(e.instancePath ?? '') ?? { extras: [], missing: [] };
      g.extras.push(e.params.additionalProperty);
      byPath.set(e.instancePath ?? '', g);
    } else if (e.keyword === 'required' && e.params?.missingProperty) {
      const g = byPath.get(e.instancePath ?? '') ?? { extras: [], missing: [] };
      g.missing.push(e.params.missingProperty);
      byPath.set(e.instancePath ?? '', g);
    }
  }

  let output = parsed;
  const renames: TypoRename[] = [];
  let cloned = false;

  for (const [path, group] of byPath) {
    const obj = navigate(parsed, path);
    if (obj == null || typeof obj !== 'object' || Array.isArray(obj)) continue;

    const available = [...group.extras];
    for (const want of group.missing) {
      if (want in obj) continue; // another rename or a prior repair already landed it
      let best: { key: string; d: number } | null = null;
      for (const x of available) {
        if (!(x in obj)) continue;
        if (x.length < 4 || want.length < 4) continue;
        const d = levenshtein(x, want, maxDistance);
        if (d >= 1 && d <= maxDistance && (!best || d < best.d)) best = { key: x, d };
      }
      if (!best) continue;

      if (!cloned) { output = structuredClone(parsed); cloned = true; }
      const target = navigate(output, path);
      target[want] = target[best.key];
      if (best.key !== want) delete target[best.key];
      available.splice(available.indexOf(best.key), 1);
      renames.push({ path, from: best.key, to: want, distance: best.d });
    }
  }

  return { output, renames };
}

// ── Mechanical type coercion ───────────────────────────────────────────
//
// Live on MP run_20261104_165552_307596 (2026-11-04): repair attempt 2
// returned the whole document with every number re-emitted as a string
// ("37.83" for 37.83) — 44 `must be number` errors, attempts exhausted,
// run died. A string that parses as a finite number under a schema that
// demands a number is a quoting slip, not a semantic judgment: coerce it
// and let re-validation decide. Same discipline as the typo renames —
// nothing is fabricated, nothing is deleted, and anything the coercion
// cannot prove safe stays on the LLM repair path.
//
// Scope: AJV `type` errors for number/integer/boolean where the value at
// instancePath is a string. `Number('')` is 0 and `Number('37,830')` is
// NaN, so junk strings fall through untouched.

export interface TypeCoercion {
  path: string;   // AJV instancePath of the value
  from: string;   // the string as written
  to: number | boolean;
  type: string;   // the schema type it is coerced to
}

export interface TypeCoercionResult {
  output: any;
  coercions: TypeCoercion[];
}

export function mechanicalTypeCoercions(parsed: any, errors: any[]): TypeCoercionResult {
  if (parsed == null || typeof parsed !== 'object' || !errors?.length) {
    return { output: parsed, coercions: [] };
  }

  let output = parsed;
  const coercions: TypeCoercion[] = [];
  let cloned = false;

  for (const e of errors) {
    const want = e.keyword === 'type' ? e.params?.type : undefined;
    if (want !== 'number' && want !== 'integer' && want !== 'boolean') continue;
    const path = e.instancePath ?? '';
    if (path === '') continue; // a type error on the root itself is not a field slip
    const value = navigate(parsed, path);
    if (typeof value !== 'string') continue;

    let to: number | boolean | undefined;
    if (want === 'boolean') {
      if (value === 'true') to = true;
      else if (value === 'false') to = false;
    } else {
      if (value.trim() === '') continue; // Number('') is 0 — not a quoting slip
      const n = Number(value);
      if (Number.isFinite(n) && (want !== 'integer' || Number.isInteger(n))) to = n;
    }
    if (to === undefined) continue;

    if (!cloned) { output = structuredClone(parsed); cloned = true; }
    const target = navigate(output, path.slice(0, path.lastIndexOf('/'))) ?? output;
    const key = path.slice(path.lastIndexOf('/') + 1);
    target[key] = to;
    coercions.push({ path, from: value, to, type: want });
  }

  return { output, coercions };
}

// ── Repair-fragment merge ──────────────────────────────────────────────
//
// Live on the same MP run: repair attempt 1 returned ONLY
// `{"one_off_items": [...]}` — the corrected fragment, not the document.
// The runner swapped it in wholesale and the next validation reported 20
// `required` errors for keys the pre-repair candidate had all had: the
// repair had destroyed the report to fix one field.
//
// A repair output that is missing root-`required` keys the pre-repair
// candidate carried is provably a fragment — it cannot validate as a
// whole document. Patch semantics instead: overlay the fragment onto the
// pre-repair candidate (objects merge key-by-key, arrays and scalars
// replace), so the corrected fields land and the rest survives. If the
// merge is wrong the next validation says so and the loop continues
// exactly as before; the status quo was strictly worse.

export function isRepairFragment(preRepair: any, repairOut: any, schema: any): boolean {
  if (preRepair == null || repairOut == null || typeof preRepair !== 'object' || typeof repairOut !== 'object') return false;
  if (Array.isArray(preRepair) || Array.isArray(repairOut)) return false;
  const required: string[] = Array.isArray(schema?.required) ? schema.required : [];
  return required.some(k => k in preRepair && !(k in repairOut));
}

export function mergeFragment(base: any, fragment: any): any {
  const out = structuredClone(base);
  const stack: Array<[any, any]> = [[out, fragment]];
  while (stack.length) {
    const [dst, src] = stack.pop()!;
    for (const [k, v] of Object.entries(src)) {
      if (v != null && typeof v === 'object' && !Array.isArray(v) && dst[k] != null && typeof dst[k] === 'object' && !Array.isArray(dst[k])) {
        stack.push([dst[k], v]);
      } else {
        dst[k] = structuredClone(v);
      }
    }
  }
  return out;
}
