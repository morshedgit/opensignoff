// A small JSON Schema (draft 2020-12) interpreter for the keyword subset the
// contract uses. It exists so the .json schema files are the only definition
// of each format and the same code runs in Node (tests, CLI) and in workerd (the kernel),
// where code-generating validators such as Ajv cannot run because `new
// Function` is blocked. Any keyword outside the subset is an error, never
// silently ignored: see `unsupportedKeywords`.

export type JsonSchema = { [key: string]: unknown } | boolean;

export type SchemaError = {
  // Keyword that failed, for example "required" or "pattern".
  keyword: string;
  // JSON Pointer into the instance, "" for the root.
  path: string;
  message: string;
};

// Keywords that only describe; the interpreter ignores them.
const ANNOTATIONS = new Set(["$schema", "$id", "$comment", "title", "description", "examples", "default"]);

// Keywords the interpreter enforces.
export const SUPPORTED_KEYWORDS: ReadonlySet<string> = new Set([
  "$defs",
  "$ref",
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "minProperties",
  "maxProperties",
  "items",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "oneOf",
]);

// Deepest nesting the interpreter walks, for schemas and for instances. The
// recursion would otherwise overflow the stack on a hostile bundle or input.
export const MAX_DEPTH = 64;

// Iterative, so it cannot overflow the stack itself.
function deeperThan(value: unknown, max: number): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length > 0) {
    const [v, d] = stack.pop()!;
    if (typeof v !== "object" || v === null) continue;
    if (d >= max) return true;
    for (const child of Array.isArray(v) ? v : Object.values(v)) stack.push([child, d + 1]);
  }
  return false;
}

const TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const pointer = (base: string, token: string | number) => `${base}/${String(token).replace(/~/g, "~0").replace(/\//g, "~1")}`;

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function matchesType(v: unknown, t: string): boolean {
  const actual = typeOf(v);
  return actual === t || (t === "number" && actual === "integer");
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

// Lists every place in a schema that uses a keyword the interpreter does not
// support, or uses a supported keyword with a value of the wrong shape.
// Returns JSON Pointers into the schema. Empty means the schema is usable.
// With pluginSchema true (schemas written by plugins), $ref, $defs and
// pattern are rejected too: a plugin schema cannot point at a missing
// definition, loop through one, or hand the kernel a regular expression that
// backtracks for seconds (ReDoS) on input the plugin also chooses. Contract
// schemas may use them, and every $ref must resolve.
// Schemas nested deeper than MAX_DEPTH are reported, not walked.
export function unsupportedKeywords(schema: unknown, options: { pluginSchema?: boolean } = {}): string[] {
  const allowRefs = !options.pluginSchema;
  const out = scan(schema, "", allowRefs, 0);
  if (allowRefs && isObject(schema)) {
    const defs = isObject(schema.$defs) ? schema.$defs : {};
    for (const ref of collectRefs(schema)) {
      if (!Object.hasOwn(defs, ref.slice("#/$defs/".length))) out.push(`${ref}: unresolved reference`);
    }
  }
  return out;
}

function collectRefs(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(collectRefs);
  if (!isObject(node)) return [];
  return Object.entries(node).flatMap(([k, v]) => (k === "$ref" && typeof v === "string" && v.startsWith("#/$defs/") ? [v] : collectRefs(v)));
}

function scan(schema: unknown, at: string, allowRefs: boolean, depth: number): string[] {
  if (depth > MAX_DEPTH) return [`${at}: schema nests deeper than ${MAX_DEPTH} levels`];
  if (typeof schema === "boolean") return [];
  if (!isObject(schema)) return [`${at || "/"}: schema must be an object or boolean`];
  const out: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    const here = pointer(at, key);
    if (ANNOTATIONS.has(key)) continue;
    if (!SUPPORTED_KEYWORDS.has(key) || (!allowRefs && (key === "$ref" || key === "$defs" || key === "pattern"))) {
      out.push(`${here}: unsupported keyword "${key}"`);
      continue;
    }
    switch (key) {
      case "$defs":
      case "properties":
        if (!isObject(value)) out.push(`${here}: must be an object`);
        else for (const [k, sub] of Object.entries(value)) out.push(...scan(sub, pointer(here, k), allowRefs, depth + 1));
        break;
      case "items":
      case "additionalProperties":
        out.push(...scan(value, here, allowRefs, depth + 1));
        break;
      case "oneOf":
        if (!Array.isArray(value) || value.length === 0) out.push(`${here}: must be a non-empty array`);
        else value.forEach((sub, i) => out.push(...scan(sub, pointer(here, i), allowRefs, depth + 1)));
        break;
      case "$ref":
        if (typeof value !== "string" || !/^#\/\$defs\/[A-Za-z0-9_-]+$/.test(value)) out.push(`${here}: only local "#/$defs/<name>" references are supported`);
        break;
      case "type":
        if (!(typeof value === "string" && TYPES.has(value))) out.push(`${here}: must be one type name (type arrays are not supported)`);
        break;
      case "enum":
        if (!Array.isArray(value) || value.length === 0) out.push(`${here}: must be a non-empty array`);
        break;
      case "required":
        if (!Array.isArray(value) || !value.every((x) => typeof x === "string")) out.push(`${here}: must be an array of strings`);
        break;
      case "pattern":
        if (typeof value !== "string") out.push(`${here}: must be a string`);
        else {
          try {
            new RegExp(value, "u");
          } catch {
            out.push(`${here}: invalid regular expression`);
          }
        }
        break;
      case "uniqueItems":
        if (typeof value !== "boolean") out.push(`${here}: must be a boolean`);
        break;
      case "const":
        break;
      default:
        if (typeof value !== "number") out.push(`${here}: must be a number`);
    }
  }
  return out;
}

// Validates `instance` against `schema`. `root` is the document that holds
// `$defs` for `$ref` lookups (defaults to `schema`).
export function validateSchema(schema: JsonSchema, instance: unknown, root: JsonSchema = schema): SchemaError[] {
  const errors: SchemaError[] = [];
  if (deeperThan(instance, MAX_DEPTH)) return [{ keyword: "depth", path: "", message: `value nests deeper than ${MAX_DEPTH} levels` }];
  if (deeperThan(schema, MAX_DEPTH)) return [{ keyword: "depth", path: "", message: `schema nests deeper than ${MAX_DEPTH} levels` }];
  check(schema, instance, "", root, errors);
  return errors;
}

function resolve(ref: string, root: JsonSchema): JsonSchema {
  const name = ref.slice("#/$defs/".length);
  const defs = isObject(root) && isObject(root.$defs) ? root.$defs : {};
  const target = Object.hasOwn(defs, name) ? defs[name] : undefined;
  if (target === undefined) throw new Error(`unresolved $ref ${ref}`);
  return target as JsonSchema;
}

function check(schema: JsonSchema, v: unknown, path: string, root: JsonSchema, errors: SchemaError[]): void {
  if (schema === true) return;
  if (schema === false) {
    errors.push({ keyword: "false", path, message: "no value is allowed here" });
    return;
  }
  const s = schema;
  const fail = (keyword: string, message: string, at = path) => errors.push({ keyword, path: at, message });

  if (typeof s.$ref === "string") check(resolve(s.$ref, root), v, path, root, errors);

  if (typeof s.type === "string" && !matchesType(v, s.type)) {
    fail("type", `must be ${s.type}, got ${typeOf(v)}`);
    return;
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => deepEqual(e, v))) fail("enum", `must be one of ${s.enum.map((e) => JSON.stringify(e)).join(", ")}`);
  if (Object.hasOwn(s, "const") && !deepEqual(s.const, v)) fail("const", `must be ${JSON.stringify(s.const)}`);

  if (typeof v === "string") {
    const length = [...v].length;
    if (typeof s.minLength === "number" && length < s.minLength) fail("minLength", `must be at least ${s.minLength} characters`);
    if (typeof s.maxLength === "number" && length > s.maxLength) fail("maxLength", `must be at most ${s.maxLength} characters`);
    if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(v)) fail("pattern", `must match ${s.pattern}`);
  }

  if (typeof v === "number") {
    if (typeof s.minimum === "number" && v < s.minimum) fail("minimum", `must be >= ${s.minimum}`);
    if (typeof s.maximum === "number" && v > s.maximum) fail("maximum", `must be <= ${s.maximum}`);
  }

  if (Array.isArray(v)) {
    if (typeof s.minItems === "number" && v.length < s.minItems) fail("minItems", `must have at least ${s.minItems} items`);
    if (typeof s.maxItems === "number" && v.length > s.maxItems) fail("maxItems", `must have at most ${s.maxItems} items`);
    if (s.uniqueItems === true) {
      v.forEach((x, i) => {
        if (v.findIndex((y) => deepEqual(x, y)) !== i) fail("uniqueItems", "duplicate item", pointer(path, i));
      });
    }
    if (s.items !== undefined) v.forEach((x, i) => check(s.items as JsonSchema, x, pointer(path, i), root, errors));
  }

  if (isObject(v)) {
    const keys = Object.keys(v);
    if (typeof s.minProperties === "number" && keys.length < s.minProperties) fail("minProperties", `must have at least ${s.minProperties} properties`);
    if (typeof s.maxProperties === "number" && keys.length > s.maxProperties) fail("maxProperties", `must have at most ${s.maxProperties} properties`);
    if (Array.isArray(s.required)) {
      for (const k of s.required as string[]) if (!Object.hasOwn(v, k)) fail("required", `missing required property "${k}"`);
    }
    const props = isObject(s.properties) ? s.properties : {};
    for (const k of keys) {
      if (Object.hasOwn(props, k)) check(props[k] as JsonSchema, v[k], pointer(path, k), root, errors);
      else if (s.additionalProperties !== undefined) {
        if (s.additionalProperties === false) fail("additionalProperties", `property "${k}" is not allowed`, pointer(path, k));
        else check(s.additionalProperties as JsonSchema, v[k], pointer(path, k), root, errors);
      }
    }
  }

  if (Array.isArray(s.oneOf)) checkOneOf(s.oneOf as JsonSchema[], v, path, root, errors);
}

// For a discriminated union (each branch fixes `type` with const), report the
// errors of the branch the instance names, which is far more useful than
// "matched none". Otherwise apply plain oneOf semantics.
function checkOneOf(branches: JsonSchema[], v: unknown, path: string, root: JsonSchema, errors: SchemaError[]): void {
  const resolved = branches.map((b) => (isObject(b) && typeof b.$ref === "string" ? resolve(b.$ref, root) : b));
  const discriminator = (b: JsonSchema) => (isObject(b) && isObject(b.properties) && isObject(b.properties.type) ? b.properties.type.const : undefined);
  if (isObject(v) && typeof v.type === "string" && resolved.every((b) => typeof discriminator(b) === "string")) {
    const named = resolved.find((b) => discriminator(b) === v.type);
    if (!named) {
      errors.push({ keyword: "oneOf", path: pointer(path, "type"), message: `unknown component type "${v.type}"; expected one of ${resolved.map(discriminator).join(", ")}` });
      return;
    }
    check(named, v, path, root, errors);
    return;
  }
  const results = resolved.map((b) => validateSchema(b, v, root));
  const passing = results.filter((r) => r.length === 0).length;
  if (passing === 1) return;
  if (passing === 0) {
    // Report the closest branch (fewest errors) so the message is concrete.
    const best = results.reduce((a, b) => (b.length < a.length ? b : a));
    errors.push({ keyword: "oneOf", path, message: `matches none of the allowed shapes; closest: ${best.map((e) => `${e.path || "/"} ${e.message}`).join("; ")}` });
  } else {
    errors.push({ keyword: "oneOf", path, message: "matches more than one allowed shape" });
  }
}
