/**
 * Checks live HTTP responses and event payloads against the OpenAPI 3.1 document that the API publishes (spec.md
 * §8.3: "test the live HTTP responses against the contract").
 *
 * The validator reads the JSON Schema keywords that the document uses. A keyword that it does not know stops it with
 * an error, so a new keyword in the document cannot pass without a check.
 */

export interface Schema {
  readonly [keyword: string]: unknown;
}

interface HeaderObject {
  readonly description?: string;
  readonly required?: boolean;
  readonly schema?: Schema;
}

interface MediaTypeObject {
  readonly schema?: Schema;
  readonly example?: unknown;
  readonly examples?: Record<string, { $ref: string } | { value: unknown }>;
}

interface ResponseObject {
  readonly description: string;
  readonly headers?: Record<string, HeaderObject | { $ref: string }>;
  readonly content?: Record<string, MediaTypeObject>;
}

interface Operation {
  readonly operationId: string;
  readonly responses: Record<string, ResponseObject | { $ref: string }>;
}

type PathItem = Partial<Record<'get' | 'post' | 'delete' | 'put' | 'patch', Operation>>;

export interface OpenApiDocument {
  readonly openapi: string;
  readonly paths: Record<string, PathItem>;
  readonly components: {
    readonly schemas: Record<string, Schema>;
    readonly responses: Record<string, ResponseObject | { $ref: string }>;
    readonly headers: Record<string, HeaderObject>;
    readonly examples: Record<string, { value: unknown } | { $ref: string }>;
  };
}

const METHODS = ['get', 'post', 'delete', 'put', 'patch'] as const;
type Method = (typeof METHODS)[number];

/** The keywords that describe a schema and assert nothing. */
const ANNOTATIONS = new Set(['title', 'description', 'default', 'deprecated', 'readOnly', 'writeOnly', 'examples', 'example', '$comment']);
/** The keywords that the validator checks. */
const ASSERTIONS = new Set([
  '$ref',
  'type',
  'const',
  'enum',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'items',
  'properties',
  'required',
  'additionalProperties',
  'allOf',
  'anyOf',
  'oneOf',
]);
/** The formats of the document. JSON Schema makes no assertion on a format; these two are assertions here. */
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The JSON type of a value. An integer is also a number. */
function typeOf(value: unknown): 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null' {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value as 'object' | 'string' | 'boolean';
}

function same(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeOf(left) !== typeOf(right)) return false;
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((item, index) => same(item, right[index]));
  if (isRecord(left) && isRecord(right)) {
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => key in right && same(left[key], right[key]));
  }
  return false;
}

const show = (value: unknown): string => {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
};

/** The node that a pointer of the document names, for example `#/components/schemas/ResearchRun`. */
function atPointer(document: OpenApiDocument, pointer: string): unknown {
  if (!pointer.startsWith('#/')) throw new Error(`The document has a reference outside of it: ${pointer}`);
  let node: unknown = document;
  for (const part of pointer.slice(2).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!isRecord(node) || !(key in node)) throw new Error(`The document has no node at ${pointer}`);
    node = node[key];
  }
  return node;
}

/** Each problem of `value` against `schema`. The path of a problem starts at the root of the value. */
export function problemsOf(document: OpenApiDocument, schema: Schema, value: unknown, path = '$', ancestors: ReadonlySet<string> = new Set()): string[] {
  for (const keyword of Object.keys(schema)) {
    if (!ANNOTATIONS.has(keyword) && !ASSERTIONS.has(keyword)) throw new Error(`The validator of the contract does not know the keyword "${keyword}" at ${path}.`);
  }
  const problems: string[] = [];
  const type = schema.type === undefined ? undefined : Array.isArray(schema.type) ? schema.type : [schema.type];
  const actual = typeOf(value);
  // The other keywords apply to the JSON type of the schema. A value of another type has its problem here and no more.
  if (type !== undefined && !(type as string[]).some((name) => name === actual || (name === 'number' && actual === 'integer'))) {
    return [`${path}: expected ${(type as string[]).join(' or ')}, received ${actual} (${show(value)})`];
  }
  if (schema.$ref !== undefined) {
    const target = schema.$ref as string;
    // A schema that refers to itself, as a card that contains a card, needs no second pass on the same value.
    const key = `${target}@${path}`;
    if (!ancestors.has(key)) problems.push(...problemsOf(document, atPointer(document, target) as Schema, value, path, new Set(ancestors).add(key)));
  }
  if (schema.const !== undefined && !same(value, schema.const)) problems.push(`${path}: expected the constant ${show(schema.const)}, received ${show(value)}`);
  if (Array.isArray(schema.enum) && !schema.enum.some((member: unknown) => same(value, member))) problems.push(`${path}: ${show(value)} is not one of ${show(schema.enum)}`);
  if (actual === 'object') {
    const record = value as Record<string, unknown>;
    for (const name of (schema.required as string[] | undefined) ?? []) {
      if (!(name in record)) problems.push(`${path}: the member "${name}" is required`);
    }
    for (const [name, property] of Object.entries((schema.properties as Record<string, Schema> | undefined) ?? {})) {
      if (name in record) problems.push(...problemsOf(document, property, record[name], `${path}.${name}`, ancestors));
    }
    const extra = schema.additionalProperties;
    if (extra === false) {
      for (const name of Object.keys(record)) {
        if (!(name in ((schema.properties as Record<string, Schema> | undefined) ?? {}))) problems.push(`${path}: the member "${name}" is not in the schema`);
      }
    } else if (isRecord(extra)) {
      for (const name of Object.keys(record)) {
        if (!(name in ((schema.properties as Record<string, Schema> | undefined) ?? {}))) {
          problems.push(...problemsOf(document, extra, record[name], `${path}.${name}`, ancestors));
        }
      }
    }
  }
  if (actual === 'array') {
    const items = schema.items;
    if (items !== undefined) (value as unknown[]).forEach((item, index) => problems.push(...problemsOf(document, items as Schema, item, `${path}[${index}]`, ancestors)));
  }
  if (actual === 'string') {
    const text = value as string;
    const length = [...text].length;
    if (schema.minLength !== undefined && length < (schema.minLength as number)) problems.push(`${path}: "${show(value)}" has fewer than ${schema.minLength} code points`);
    if (schema.maxLength !== undefined && length > (schema.maxLength as number)) problems.push(`${path}: "${show(value)} has more than ${schema.maxLength} code points`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern as string, 'u').test(text)) problems.push(`${path}: "${show(value)} does not match ${schema.pattern}`);
    if (schema.format === 'date-time' && !DATE_TIME.test(text)) problems.push(`${path}: "${show(value)} is not a date-time with a time zone`);
    if (schema.format === 'uri') {
      try {
        if (/\s/.test(text)) throw new Error('whitespace');
        new URL(text);
      } catch {
        problems.push(`${path}: "${show(value)} is not a URI`);
      }
    }
  }
  if (actual === 'number' || actual === 'integer') {
    const number = value as number;
    if (schema.minimum !== undefined && number < (schema.minimum as number)) problems.push(`${path}: ${number} is below the minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && number > (schema.maximum as number)) problems.push(`${path}: ${number} is above the maximum ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && number <= (schema.exclusiveMinimum as number)) problems.push(`${path}: ${number} is not above ${schema.exclusiveMinimum}`);
    if (schema.exclusiveMaximum !== undefined && number >= (schema.exclusiveMaximum as number)) problems.push(`${path}: ${number} is not below ${schema.exclusiveMaximum}`);
  }
  for (const [keyword, accepted] of [['allOf', Infinity], ['anyOf', 1], ['oneOf', 1]] as const) {
    const branches = schema[keyword];
    if (!Array.isArray(branches)) continue;
    const results = branches.map((branch: Schema) => problemsOf(document, branch, value, path, ancestors));
    const passing = results.filter((result: unknown) => Array.isArray(result) && result.length === 0).length;
    const ok = keyword === 'oneOf' ? passing === 1 : keyword === 'anyOf' ? passing >= 1 : passing === branches.length;
    if (!ok) {
      const first = results.find((result: string[]) => result.length > 0) ?? [];
      problems.push(`${path}: ${passing} of the ${branches.length} schemas of ${keyword} accept the value. ${first.join(' ')}`.trim());
    }
  }
  return problems;
}

/** The pattern of a template path: a parameter in braces agrees with each characters of one segment. */
function patternOf(template: string): RegExp {
  const source = template
    .split('/')
    .map((segment) => (/^\{[A-Za-z][A-Za-z0-9]*\}$/.test(segment) ? '[^/]+' : segment.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${source}$`);
}

/** The operation of the document for a method and a path, with the template of the path. */
function operationOf(document: OpenApiDocument, method: string, path: string): { template: string; operation: Operation } | undefined {
  for (const [template, item] of Object.entries(document.paths)) {
    const operation = item[method.toLowerCase() as Method];
    if (operation !== undefined && patternOf(template).test(path)) return { template, operation };
  }
  return undefined;
}

/** The schema of each media type that shows an example, by the name of the example. */
function usesOfExamples(document: OpenApiDocument): Map<string, Schema> {
  const uses = new Map<string, Schema>();
  for (const item of Object.values(document.paths)) {
    for (const method of METHODS) {
      const operation = item[method];
      if (operation === undefined) continue;
      for (const response of Object.values(operation.responses)) {
        for (const media of Object.values(responseOf(document, response).content ?? {})) {
          for (const name of Object.keys(media.examples ?? {})) {
            if (media.schema !== undefined) uses.set(name, media.schema);
          }
        }
      }
    }
  }
  return uses;
}

function responseOf(document: OpenApiDocument, response: ResponseObject | { $ref: string }): ResponseObject {
  return '$ref' in response ? (atPointer(document, response.$ref) as ResponseObject) : response;
}

function headerOf(document: OpenApiDocument, header: HeaderObject | { $ref: string }): HeaderObject {
  return '$ref' in header ? (atPointer(document, header.$ref) as HeaderObject) : header;
}

/** What one test of the contract checked: each response, each event of a stream, and each problem that it found. */
export interface ContractCounters {
  responses: number;
  events: number;
}

/** The published contract of one running API. Each method adds the problems that it finds to `problems`. */
export class Contract {
  readonly problems: string[] = [];
  readonly counters: ContractCounters = { responses: 0, events: 0 };
  /** Each `METHOD template status` that a response used and that the document describes. */
  readonly checked: string[] = [];

  private constructor(readonly document: OpenApiDocument) {}

  /** Makes the contract from the document that `GET /v1/openapi.json` returned. The examples of the document must pass. */
  static of(document: OpenApiDocument): Contract {
    const contract = new Contract(document);
    // The validator accepts each example of the document where the document shows it. A response that differs from its
    // schema fails below.
    const uses = usesOfExamples(document);
    for (const [name, example] of Object.entries(document.components.examples)) {
      const schema = uses.get(name);
      if (schema === undefined) continue;
      const value = '$ref' in example ? atPointer(document, example.$ref) : example.value;
      contract.check(`the example ${name} of the document`, problemsOf(document, schema, value));
    }
    return contract;
  }

  private check(what: string, problems: string[]): void {
    for (const problem of problems) this.problems.push(`${what}: ${problem}`);
  }

  /** The template of the path of a request, or `undefined` when the document has no path for it. */
  templateOf(path: string): string | undefined {
    return operationOf(this.document, 'get', path)?.template;
  }

  /** The problems of a value against a schema of the components of the document, by its name. */
  schemaProblems(name: string, value: unknown): string[] {
    const schema = this.document.components.schemas[name];
    if (schema === undefined) throw new Error(`The document has no schema "${name}".`);
    return problemsOf(this.document, schema, value);
  }

  /**
   * Checks one response against its operation: the status is documented, each documented header is present, the
   * media type is documented and the body agrees with its schema. A response without content has an empty body. The
   * body of a stream is not JSON: its events go through `event`.
   */
  response(method: string, path: string, status: number, headers: Headers, bodyText: string, stream = false): void {
    this.counters.responses += 1;
    const found = operationOf(this.document, method, path);
    if (found === undefined) {
      this.problems.push(`${method} ${path}: the document has no operation for it.`);
      return;
    }
    const { template, operation } = found;
    const what = `${method.toUpperCase()} ${template} ${status}`;
    this.checked.push(what);
    const documented = operation.responses[String(status)];
    if (documented === undefined) {
      this.problems.push(`${what}: the document has no response with this status.`);
      return;
    }
    const response = responseOf(this.document, documented);
    for (const [name, declared] of Object.entries(response.headers ?? {})) {
      const header = headerOf(this.document, declared);
      const value = headers.get(name);
      if (value === null) {
        if (header.required === true) this.problems.push(`${what}: the header "${name}" is required and is absent.`);
        continue;
      }
      if (header.schema !== undefined) this.check(`${what} header ${name}`, problemsOf(this.document, header.schema, value, '$'));
    }
    const mediaType = (headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const content = Object.entries(response.content ?? {});
    if (content.length === 0) {
      if (bodyText !== '') this.problems.push(`${what}: the document has no content for this status, and the response has a body.`);
      return;
    }
    const media = content.find(([type]) => type.toLowerCase() === mediaType);
    if (media === undefined || media[1].schema === undefined) {
      this.problems.push(`${what}: the document has no content of type "${mediaType}".`);
      return;
    }
    if (stream) return;
    let body: unknown = bodyText;
    if (mediaType.includes('json')) {
      try {
        body = JSON.parse(bodyText);
      } catch {
        this.problems.push(`${what}: the body is not JSON.`);
        return;
      }
    }
    this.check(what, problemsOf(this.document, media[1].schema, body));
  }

  /** Checks the status and the headers of a response whose body is a stream. */
  streamHead(path: string, status: number, headers: Headers): void {
    this.response('GET', path, status, headers, '', true);
  }

  /** Checks one event of a stream, or of a page, against `ResearchEvent`. */
  event(event: unknown): void {
    this.counters.events += 1;
    this.check('an event of a stream', this.schemaProblems('ResearchEvent', event));
  }
}

/** A copy of `value` with the member at `path` replaced. The test uses it to make a value that the schema refuses. */
export function withMember<T>(value: T, path: string[], replacement: unknown): T {
  const copy: unknown = structuredClone(value);
  let node: Record<string, unknown> = copy as Record<string, unknown>;
  for (const name of path.slice(0, -1)) node = node[name] as Record<string, unknown>;
  node[path.at(-1) as string] = replacement;
  return copy as T;
}
