type Schema = Record<string, unknown>;
type Data = { [key: string]: unknown };

const isObject = (v: unknown): v is Data => typeof v === "object" && v !== null && !Array.isArray(v);

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isObject(value);
    default:
      return false;
  }
}

function resolveRef(root: unknown, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    if (!isObject(node)) return undefined;
    node = node[part.replaceAll("~1", "/").replaceAll("~0", "~")];
  }
  return node;
}

function check(root: unknown, schema: unknown, value: unknown, path: string): string | null {
  if (schema === true) return null;
  if (schema === false) return `${path}: no value is allowed here`;
  if (!isObject(schema)) return `${path}: invalid schema`;

  if (typeof schema.$ref === "string") {
    const target = resolveRef(root, schema.$ref);
    if (target === undefined) return `${path}: unresolved $ref ${schema.$ref}`;
    const err = check(root, target, value, path);
    if (err) return err;
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    return `${path}: value is not in the enum`;
  }
  if ("const" in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) {
    return `${path}: value differs from const`;
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeof t === "string" && typeMatches(t, value))) {
      return `${path}: expected ${types.join(" or ")}`;
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return `${path}: string is shorter than ${schema.minLength}`;
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return `${path}: string is longer than ${schema.maxLength}`;
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      return `${path}: string does not match the pattern`;
    }
  }

  if (typeof value === "number") {
    const rules: [string, unknown, (v: number, limit: number) => boolean][] = [
      ["minimum", schema.minimum, (v, limit) => v >= limit],
      ["maximum", schema.maximum, (v, limit) => v <= limit],
      ["exclusiveMinimum", schema.exclusiveMinimum, (v, limit) => v > limit],
      ["exclusiveMaximum", schema.exclusiveMaximum, (v, limit) => v < limit],
    ];
    for (const [name, limit, ok] of rules) {
      if (typeof limit === "number" && !ok(value, limit)) return `${path}: value breaks ${name} ${limit}`;
    }
    if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
      const scaled = Math.round(value / schema.multipleOf) * schema.multipleOf;
      if (Math.abs(scaled - value) > 1e-9) return `${path}: value is not a multiple of ${schema.multipleOf}`;
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${path}: array has fewer than ${schema.minItems} items`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${path}: array has more than ${schema.maxItems} items`;
    }
    if (schema.uniqueItems === true && new Set(value.map((v) => JSON.stringify(v))).size !== value.length) {
      return `${path}: array items are not unique`;
    }
    for (let i = 0; i < value.length; i++) {
      if (schema.items !== undefined) {
        const err = check(root, schema.items, value[i], `${path}[${i}]`);
        if (err) return err;
      }
    }
  }

  if (isObject(value)) {
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (typeof key === "string" && !(key in value)) return `${path}.${key}: required field is missing`;
    }
    const properties = isObject(schema.properties) ? schema.properties : {};
    for (const [key, sub] of Object.entries(properties)) {
      if (key in value) {
        const err = check(root, sub, value[key], `${path}.${key}`);
        if (err) return err;
      }
    }
    const extra = Object.keys(value).filter((key) => !(key in properties));
    if (schema.additionalProperties === false && extra.length > 0) {
      return `${path}.${extra[0]}: field is not in the schema`;
    }
    if (isObject(schema.additionalProperties)) {
      for (const key of extra) {
        const err = check(root, schema.additionalProperties, value[key], `${path}.${key}`);
        if (err) return err;
      }
    }
  }

  const valid = (sub: unknown) => check(root, sub, value, path) === null;

  if (Array.isArray(schema.anyOf) && !schema.anyOf.some(valid)) {
    return `${path}: value matches none of anyOf`;
  }
  if (Array.isArray(schema.oneOf)) {
    const passed = schema.oneOf.filter(valid).length;
    if (passed !== 1) return `${path}: value matches ${passed} of oneOf`;
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      const err = check(root, sub, value, path);
      if (err) return err;
    }
  }
  if (schema.not !== undefined && valid(schema.not)) return `${path}: value matches the forbidden schema`;

  return null;
}

export function validateSchema(schema: unknown, value: unknown): string | null {
  return check(schema, schema, value, "$");
}

export function parseJson(text: string): { ok: boolean; value: unknown } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: undefined };
  }
}
