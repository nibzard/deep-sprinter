import { beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createApiHandler, type ApiHandlerOptions } from '../src/api/index';
import openapiFile from '../src/api/openapi.json';
import { PROBLEM_STATUS, ProblemError, problemResponse } from '../src/api/problems';
import { encodeCursor } from '../src/api/responses';
import { API_OPERATIONS } from '../src/api/router';
import { parseEventCursor } from '../src/api/schemas';
import { CONTRACT_LIMITS } from '../src/service/validation/limits';

const ORIGIN = 'http://api.local';
const RUN_ID = 'run_4f6c2a10';
const RUN_PATH = `/v1/research-runs/${RUN_ID}`;
const PROBLEM_MEDIA_TYPE = 'application/problem+json';
const PROBLEM_TYPE_BASE = 'https://durable-researcher.local/problems';
const API_KEY = 'secret-key-1';
/** The name of the variable is a part of the contract. The test does not read it from the code. */
const API_KEY_VARIABLE = 'DEEP_SPRINTER_API_KEY';
const VALID_BODY = { topic: 'How do fast inference providers change the economics of deep research?' };
const VALID_HARNESS = { type: 'massively_parallel' };
const VALID_KEY = 'idem-key-0001';
const UNRUNNABLE_HARNESS_TYPES = [
  'campaign_pulses',
  'single_agent',
  'fixed_team',
  'async_subagents',
  'orchestrator_blocking_subagents',
  'redundant_fanout',
];
/** Statuses with which the API refuses a request before the operation runs. */
const REFUSED_STATUSES = [400, 401, 405, 413, 415, 429];
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
type HttpMethod = (typeof HTTP_METHODS)[number];

interface Schema {
  [keyword: string]: any;
}

interface Parameter {
  name: string;
  in: string;
  required?: boolean;
  description?: string;
  schema?: Schema;
}

interface MediaType {
  schema?: Schema;
  example?: unknown;
  examples?: Record<string, unknown>;
}

interface ResponseObject {
  description: string;
  headers?: Record<string, unknown>;
  content?: Record<string, MediaType>;
}

interface Operation {
  operationId: string;
  description?: string;
  parameters?: unknown[];
  requestBody?: { required?: boolean; content: Record<string, MediaType> };
  responses: Record<string, ResponseObject | { $ref: string }>;
  security?: Record<string, string[]>[];
}

type PathItem = { parameters?: unknown[] } & Partial<Record<HttpMethod, Operation>>;

interface OpenApiDocument {
  openapi: string;
  info: { title: string; version: string; description: string };
  paths: Record<string, PathItem>;
  security?: Record<string, string[]>[];
  components: {
    securitySchemes?: Record<string, Schema>;
    parameters: Record<string, Parameter | { $ref: string }>;
    schemas: Record<string, Schema>;
  };
}

/** Error classes of the published contract. */
const PROBLEM_CLASSES = {
  bad_request: { status: 400, title: 'Bad Request' },
  harness_unavailable: { status: 400, title: 'Harness Unavailable' },
  unauthorized: { status: 401, title: 'Unauthorized' },
  not_found: { status: 404, title: 'Not Found' },
  method_not_allowed: { status: 405, title: 'Method Not Allowed' },
  conflict: { status: 409, title: 'Conflict' },
  payload_too_large: { status: 413, title: 'Payload Too Large' },
  unsupported_media_type: { status: 415, title: 'Unsupported Media Type' },
  too_many_requests: { status: 429, title: 'Too Many Requests' },
  internal_error: { status: 500, title: 'Internal Error' },
} as const;
type ProblemClass = keyof typeof PROBLEM_CLASSES;

/** The endpoints of the table in `spec.md` §8.3. The spec writes `{id}` as `:id`. */
const SPEC_ENDPOINTS: [method: string, path: string][] = [
  ['GET', '/v1/openapi.json'],
  ['GET', '/v1/capabilities'],
  ['POST', '/v1/research-runs'],
  ['GET', '/v1/research-runs'],
  ['GET', '/v1/research-runs/{id}'],
  ['GET', '/v1/research-runs/{id}/sources'],
  ['GET', '/v1/research-runs/{id}/events'],
  ['GET', '/v1/research-runs/{id}/stream'],
  ['GET', '/v1/research-runs/{id}/report'],
  ['POST', '/v1/research-runs/{id}/actions/finalize'],
  ['POST', '/v1/research-runs/{id}/actions/cancel'],
  ['DELETE', '/v1/research-runs/{id}'],
];

/** Each public event type of `spec.md` §8.2 and the members of its payload. */
const EVENT_PAYLOADS: Record<string, string[]> = {
  'run.started': ['startedAt'],
  'run.phase': ['phase'],
  'run.stats': ['activeBranches', 'sourcesExamined', 'findings'],
  'finding.upserted': ['finding'],
  'finding.removed': ['findingId', 'version'],
  'report.started': ['version'],
  'report.delta': ['version', 'offset', 'text'],
  'report.completed': ['artifactId', 'version', 'revised', 'verificationStatus'],
  'run.terminal': ['status'],
};

function handler(options: ApiHandlerOptions = {}): (request: Request) => Promise<Response> {
  return createApiHandler({ apiKey: null, environment: 'test', ...options });
}

function call(method: string, path: string, init: RequestInit = {}): Request {
  return new Request(`${ORIGIN}${path}`, { method, ...init });
}

function post(body: string, headers: Record<string, string> = {}): Request {
  return call('POST', '/v1/research-runs', { headers: { 'Content-Type': 'application/json', ...headers }, body });
}

function create(body: unknown, headers: Record<string, string> = {}): Request {
  return post(typeof body === 'string' ? body : JSON.stringify(body), { 'Idempotency-Key': VALID_KEY, ...headers });
}

function withHarness(harness: unknown): Record<string, unknown> {
  return { ...VALID_BODY, harness };
}

function isRef(node: unknown): node is { $ref: string } {
  return typeof node === 'object' && node !== null && '$ref' in node;
}

function resolvePointer(ref: string): unknown {
  let node: unknown = document;
  for (const part of ref.replace(/^#/, '').split('/').filter(Boolean)) {
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  }
  return node;
}

/** Reads a node of the document. A reference gives the node that it points to. */
function dereference<T>(node: unknown): T {
  return (isRef(node) ? resolvePointer(node.$ref) : node) as T;
}

function collectRefs(node: unknown, refs: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const entry of node) collectRefs(entry, refs);
  } else if (typeof node === 'object' && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string') refs.push(value);
      else collectRefs(value, refs);
    }
  }
  return refs;
}

function operationOf(method: string, path: string): Operation {
  const operation = document.paths[path]?.[method.toLowerCase() as HttpMethod];
  if (operation === undefined) throw new Error(`The document has no operation ${method} ${path}`);
  return operation;
}

function responseOf(operation: Operation, status: string): ResponseObject {
  return dereference<ResponseObject>(operation.responses[status]);
}

function parametersOf(method: string, path: string): Parameter[] {
  const item = document.paths[path];
  return [...(item.parameters ?? []), ...(operationOf(method, path).parameters ?? [])].map((parameter) =>
    dereference<Parameter>(parameter),
  );
}

function mediaOf(method: string, path: string, status: string, mediaType: string): MediaType {
  const media = responseOf(operationOf(method, path), status).content?.[mediaType];
  if (media === undefined) throw new Error(`The document has no ${status} ${mediaType} response for ${method} ${path}`);
  return media;
}

function schemaOf(media: MediaType): Schema {
  return dereference<Schema>(media.schema);
}

function problemSchemaName(code: string): string {
  return `${code
    .split('_')
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join('')}Problem`;
}

/** The problem schemas that a response can send: the schema itself, or one member of its `oneOf`. */
function problemSchemasOf(media: MediaType): Schema[] {
  return ((media.schema?.oneOf ?? [media.schema]) as Schema[]).map((option) => dereference<Schema>(option));
}

/** The values of the examples of a media type: `example`, and each named example, also through a reference. */
function exampleValuesOf(media: MediaType): unknown[] {
  const named = Object.values(media.examples ?? {}).map(
    (example) => dereference<{ value: unknown }>(example).value,
  );
  return media.example === undefined ? named : [media.example, ...named];
}

/** `[method, path]` for each operation of the document. The router lists the same operations. */
function documentedOperations(): [string, string][] {
  return Object.entries(document.paths).flatMap(([path, item]) =>
    HTTP_METHODS.flatMap((method) => (item[method] === undefined ? [] : [[method.toUpperCase(), path] as [string, string]])),
  );
}

function sortedOperations(operations: [string, string][]): [string, string][] {
  return operations.slice().sort((first, second) => first[1].localeCompare(second[1]) || first[0].localeCompare(second[0]));
}

async function problemOf(response: Response): Promise<Record<string, any>> {
  expect(response.headers.get('Content-Type')).toBe(PROBLEM_MEDIA_TYPE);
  return response.json();
}

/** Returns `[status, type, detail]`. An assertion that compares it shows these three values. */
async function problemTriple(response: Response): Promise<[number, string, string]> {
  const body = await problemOf(response);
  return [response.status, body.type, body.detail];
}

async function expectProblem(response: Response, code: ProblemClass, detail: string): Promise<Record<string, any>> {
  const body = await problemOf(response);
  expect([response.status, body.type, body.detail]).toEqual([
    PROBLEM_CLASSES[code].status,
    `${PROBLEM_TYPE_BASE}/${code}`,
    detail,
  ]);
  return body;
}

/** Returns a line for each request that the API refused. An empty list means that each request passed the request checks. */
async function refusals(api: (request: Request) => Promise<Response>, requests: [string, Request][]): Promise<string[]> {
  const lines: string[] = [];
  for (const [label, request] of requests) {
    const response = await api(request);
    if (REFUSED_STATUSES.includes(response.status)) lines.push(`${label}: ${response.status} ${await response.text()}`);
  }
  return lines;
}

let document: OpenApiDocument;

beforeAll(async () => {
  document = await (await handler()(call('GET', '/v1/openapi.json'))).json();
});

/** Checks the rules of OpenAPI 3.1 that a client or a validator tool needs to read the document. */
function structuralProblems(doc: OpenApiDocument): string[] {
  const problems: string[] = [];
  const reject = (message: string) => problems.push(message);
  const allowMembers = (object: Record<string, unknown>, allowed: readonly string[], where: string) => {
    for (const member of Object.keys(object)) {
      if (!allowed.includes(member) && !member.startsWith('x-')) reject(`${where} has the unknown member ${member}`);
    }
  };
  const securitySchemes = Object.keys(doc.components.securitySchemes ?? {});
  const checkSecurity = (requirements: Record<string, string[]>[] | undefined, where: string) => {
    for (const requirement of requirements ?? []) {
      for (const scheme of Object.keys(requirement)) {
        if (!securitySchemes.includes(scheme)) reject(`${where} requires the unknown security scheme ${scheme}`);
      }
    }
  };

  for (const ref of collectRefs(doc)) {
    if (!ref.startsWith('#/')) reject(`${ref} is not a local reference`);
    else if (resolvePointer(ref) === undefined) reject(`${ref} does not resolve`);
  }
  if (!/^3\.1\.\d+(-\S+)?$/.test(doc.openapi)) reject(`openapi is ${doc.openapi}`);
  for (const member of ['title', 'version'] as const) {
    if (typeof doc.info[member] !== 'string' || doc.info[member].trim() === '') reject(`info.${member} is missing`);
  }
  allowMembers(doc as unknown as Record<string, unknown>, ['openapi', 'info', 'servers', 'paths', 'components', 'security', 'tags', 'externalDocs'], 'document');
  checkSecurity(doc.security, 'document');
  allowMembers(doc.components as unknown as Record<string, unknown>, ['schemas', 'responses', 'parameters', 'examples', 'requestBodies', 'headers', 'securitySchemes', 'links', 'callbacks', 'pathItems'], 'components');

  for (const [name, scheme] of Object.entries(doc.components.securitySchemes ?? {})) {
    if (!['http', 'apiKey', 'oauth2', 'openIdConnect', 'mutualTLS'].includes(scheme.type)) {
      reject(`securitySchemes.${name} has the unknown type ${scheme.type}`);
    }
    if (scheme.type === 'http' && typeof scheme.scheme !== 'string') reject(`securitySchemes.${name} has no scheme`);
  }

  const operationIds = new Set<string>();
  for (const [path, item] of Object.entries(doc.paths)) {
    if (!path.startsWith('/')) reject(`The path ${path} does not start with a slash`);
    allowMembers(item as unknown as Record<string, unknown>, ['$ref', 'summary', 'description', 'servers', 'parameters', ...HTTP_METHODS], `paths ${path}`);
    const templateParameters = [...path.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]);

    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (operation === undefined) continue;
      const where = `${method.toUpperCase()} ${path}`;
      allowMembers(
        operation as unknown as Record<string, unknown>,
        ['tags', 'summary', 'description', 'externalDocs', 'operationId', 'parameters', 'requestBody', 'responses', 'callbacks', 'deprecated', 'security', 'servers'],
        where,
      );

      if (typeof operation.operationId !== 'string' || operation.operationId === '') reject(`${where} has no operationId`);
      else if (operationIds.has(operation.operationId)) reject(`${where} repeats the operationId ${operation.operationId}`);
      operationIds.add(operation.operationId);
      checkSecurity(operation.security, where);

      if (Object.keys(operation.responses ?? {}).length === 0) reject(`${where} has no responses`);
      for (const [status, response] of Object.entries(operation.responses ?? {})) {
        if (status !== 'default' && !/^[1-5](?:[0-9]{2}|XX)$/.test(status)) reject(`${where} has the invalid response status ${status}`);
        const full = dereference<ResponseObject>(response);
        if (full === undefined) continue;
        if (typeof full.description !== 'string') reject(`${where} ${status} has no description`);
        for (const [mediaType, media] of Object.entries(full.content ?? {})) {
          if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mediaType)) reject(`${where} ${status} has the invalid media type ${mediaType}`);
          if (media.schema === undefined && media.example === undefined && media.examples === undefined) {
            reject(`${where} ${status} ${mediaType} has no schema and no example`);
          }
        }
        for (const [headerName, header] of Object.entries(full.headers ?? {})) {
          const fullHeader = dereference<Schema>(header);
          if (fullHeader.schema === undefined && fullHeader.content === undefined) reject(`${where} ${status} header ${headerName} has no schema`);
        }
      }
      for (const [mediaType, media] of Object.entries(operation.requestBody?.content ?? {})) {
        if (media.schema === undefined) reject(`${where} request body ${mediaType} has no schema`);
      }

      const parameters = [...(item.parameters ?? []), ...(operation.parameters ?? [])].map((parameter) =>
        dereference<Parameter>(parameter),
      );
      const declared = new Set<string>();
      for (const parameter of parameters) {
        if (parameter === undefined) continue;
        const key = `${parameter.in} ${parameter.name}`;
        if (!['path', 'query', 'header', 'cookie'].includes(parameter.in)) {
          reject(`${where} parameter ${parameter.name} has the unknown location ${parameter.in}`);
        }
        if (declared.has(key)) reject(`${where} declares ${key} two times`);
        declared.add(key);
        if (parameter.in === 'path' && parameter.required !== true) reject(`${where} path parameter ${parameter.name} is not required`);
        if (parameter.schema?.examples === undefined && parameter.schema?.default === undefined) {
          reject(`${where} parameter ${parameter.name} has no sample value`);
        }
      }
      for (const name of templateParameters) {
        if (!declared.has(`path ${name}`)) reject(`${where} does not declare the path parameter ${name}`);
      }
      for (const key of declared) {
        if (key.startsWith('path ') && !templateParameters.includes(key.slice(5))) {
          reject(`${where} declares ${key}, but the path template has no such parameter`);
        }
      }
    }
  }

  return problems;
}

describe('GET /v1/openapi.json', () => {
  test('serves the committed OpenAPI 3.1 document without an API key', async () => {
    const response = await handler({ apiKey: API_KEY })(call('GET', '/v1/openapi.json'));

    expect([response.status, response.headers.get('Content-Type')]).toEqual([200, 'application/json']);
    expect([document.openapi, document.info.title]).toEqual(['3.1.0', 'Deep Sprinter API']);
    expect(document).toEqual(openapiFile);
  });

  test('is a valid OpenAPI document', () => {
    expect(structuralProblems(document)).toEqual([]);
  });

  test('the structural check rejects a broken document', () => {
    const broken = structuredClone(document);
    const createOperation = broken.paths['/v1/research-runs'].post!;
    delete (createOperation as Partial<Operation>).responses;
    broken.paths['/v1/research-runs'].get!.operationId = 'createRun';
    const health = broken.paths['/healthz'].get!.responses['200'] as ResponseObject;
    health.content!['application/json'].schema = { $ref: '#/components/schemas/Missing' };

    expect(structuralProblems(broken).sort()).toEqual(
      [
        'POST /v1/research-runs has no responses',
        'POST /v1/research-runs repeats the operationId createRun',
        '#/components/schemas/Missing does not resolve',
      ].sort(),
    );
  });

  test('covers each endpoint of the table in spec.md section 8.3, and /healthz', () => {
    expect(sortedOperations(documentedOperations())).toEqual(sortedOperations([['GET', '/healthz'], ...SPEC_ENDPOINTS]));
  });

  test('documents the create run operation with 202, Location and the run', () => {
    const operation = operationOf('POST', '/v1/research-runs');
    const accepted = responseOf(operation, '202');
    const location = dereference<Schema>(accepted.headers?.Location);
    const retryAfter = dereference<Schema>(accepted.headers?.['Retry-After']);

    expect(Object.keys(operation.responses)).toEqual(['202', '400', '401', '409', '413', '415', '429', '500']);
    expect([location.required, location.schema.examples[0].startsWith(RUN_PATH)]).toEqual([true, true]);
    expect([retryAfter.required, retryAfter.schema.examples]).toEqual([true, ['5']]);
    expect(schemaOf(accepted.content!['application/json'])).toBe(document.components.schemas.ResearchRun);
    expect(operation.requestBody?.required).toBe(true);
  });

  test('documents the paginated list', () => {
    const schema = schemaOf(mediaOf('GET', '/v1/research-runs', '200', 'application/json'));

    expect(parametersOf('GET', '/v1/research-runs').map((parameter) => `${parameter.in} ${parameter.name}`)).toEqual(['query limit', 'query cursor']);
    expect([schema.required, schema.properties.nextCursor.type]).toEqual([['data', 'nextCursor'], ['string', 'null']]);
    expect(schema.properties.data.items).toEqual({ $ref: '#/components/schemas/ResearchRun' });
  });

  test('documents event polling with the after parameter and the upstream limits', () => {
    const parameters = parametersOf('GET', '/v1/research-runs/{id}/events');
    const after = parameters.find((parameter) => parameter.name === 'after');
    const limit = parameters.find((parameter) => parameter.name === 'limit');
    const schema = schemaOf(mediaOf('GET', '/v1/research-runs/{id}/events', '200', 'application/json'));

    expect(parameters.map((parameter) => `${parameter.in} ${parameter.name}`)).toEqual(['path id', 'query after', 'query limit']);
    expect(after?.schema).toEqual({ type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, examples: [14] });
    expect(limit?.schema).toEqual({ type: 'integer', minimum: 1, maximum: 100, default: 20 });
    expect(after?.description).toContain('exclusive lower bound');
    expect([schema.required, schema.properties.data.items]).toEqual([['data'], { $ref: '#/components/schemas/ResearchEvent' }]);
    expect(Object.keys(schema.properties)).toEqual(['data']);
  });

  test('documents the stream with its media type, event identifiers and the replay cursor', () => {
    const operation = operationOf('GET', '/v1/research-runs/{id}/stream');
    const stream = responseOf(operation, '200');
    const media = mediaOf('GET', '/v1/research-runs/{id}/stream', '200', 'text/event-stream');
    const frames = String(media.example)
      .split('\n\n')
      .filter((frame) => frame !== '' && !frame.startsWith(':'));

    expect(Object.keys(stream.content ?? {})).toEqual(['text/event-stream']);
    expect(parametersOf('GET', '/v1/research-runs/{id}/stream').map((parameter) => `${parameter.in} ${parameter.name}`)).toEqual([
      'path id',
      'query after',
      'header Last-Event-ID',
    ]);
    for (const text of ['`id:`', '`data:`', '`Last-Event-ID`', '`after`', '`run.terminal`', '`run.stats`', '`eventWatermark`', '`404 not_found`']) {
      expect(operation.description).toContain(text);
    }
    expect((stream.headers?.['Cache-Control'] as Schema).schema.const).toBe('no-cache');
    expect((stream.headers?.['X-Accel-Buffering'] as Schema).schema.const).toBe('no');
    // A stream opens with a heartbeat, so the client sees the headers and the first bytes at once.
    expect(String(media.example).startsWith(': heartbeat\n\n')).toBe(true);
    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) {
      const [idLine, dataLine] = frame.split('\n');
      const event = JSON.parse(dataLine.slice('data: '.length));
      expect([idLine, Object.keys(event).sort()]).toEqual([`id: ${event.id}`, schemaOf(media).required.slice().sort()]);
    }

    // The stream has the problem responses of a request that its checks refuse, before the service answers.
    expect(Object.keys(operation.responses)).toEqual(['200', '400', '401', '404', '500']);
  });

  test('documents the unit of the offset of a report.delta chunk and the rule of a replay', () => {
    const description = String(document.components.schemas.ReportDeltaPayload.description);

    for (const text of ['Unicode code points from the start of the draft', 'the new text only', 'merges no chunks', 'changes no offset']) {
      expect(description).toContain(text);
    }
    for (const text of ['replay', '`Last-Event-ID`', 'A closed connection does not stop the run']) {
      expect(operationOf('GET', '/v1/research-runs/{id}/stream').description).toContain(text);
    }
  });

  test('documents a list cursor that the API gives', () => {
    const example: string = dereference<Parameter>(document.components.parameters.ListCursor).schema!.examples[0];
    const run = { createdAt: '2026-11-27T18:42:03.000Z', id: RUN_ID };

    expect(example).toBe(encodeCursor(run));
  });

  test('documents the clock of the times of a run', () => {
    const { schemas } = document.components;

    for (const text of [
      '## Times',
      '`createdAt`, `updatedAt`, `deadlineAt` and `timings` of a run are on the clock of the service that made the run',
      'Do not measure that time with the clock of the client',
    ]) {
      expect(document.info.description).toContain(text);
    }
    expect(schemas.ResearchRun.properties.createdAt.description).toContain('on the clock of the service');
    expect(schemas.ResearchRun.properties.updatedAt.description).toContain('the last change of the status');
    expect(schemas.RunTimings.description).toContain('the clock of the client is not part of it');
  });

  test('documents authentication', () => {
    expect(document.security).toEqual([{ bearerAuth: [] }]);
    expect(document.components.securitySchemes?.bearerAuth).toEqual(expect.objectContaining({ type: 'http', scheme: 'bearer' }));

    for (const [method, path] of SPEC_ENDPOINTS) {
      const isPublic = path === '/v1/openapi.json';
      expect([path, operationOf(method, path).security]).toEqual([path, isPublic ? [] : undefined]);
    }
    for (const text of ['Authorization: Bearer <key>', API_KEY_VARIABLE, '401 unauthorized', '404 not_found']) {
      expect(document.info.description).toContain(text);
    }
  });

  test('documents the request schema and a response schema for each operation', () => {
    const schemas = document.components.schemas;
    const request = schemas.CreateResearchRunRequest;

    expect([request.required, request.additionalProperties]).toEqual([['topic'], false]);
    expect(Object.keys(request.properties)).toEqual(['topic', 'depth', 'optimizeFor', 'harness']);
    expect([schemas.ApiDepth.enum, schemas.OptimizeFor.enum]).toEqual([['quick', 'deep'], ['latency', 'balanced', 'quality']]);
    expect([schemas.MassivelyParallelHarness.properties.type, schemas.MassivelyParallelHarness.additionalProperties]).toEqual([
      { const: 'massively_parallel' },
      false,
    ]);
    expect(operationOf('POST', '/v1/research-runs').requestBody?.content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/CreateResearchRunRequest',
    });

    for (const [method, path] of SPEC_ENDPOINTS) {
      const operation = operationOf(method, path);
      const success = Object.keys(operation.responses).filter((status) => status.startsWith('2'));
      expect([path, success.length > 0]).toEqual([path, true]);
      for (const status of success) {
        const content = responseOf(operation, status).content;
        if (status === '204') expect([path, content]).toEqual([path, undefined]);
        else {
          expect([path, Object.keys(content ?? {}).length > 0]).toEqual([path, true]);
          for (const media of Object.values(content ?? {})) expect(media.schema).toBeDefined();
        }
      }
    }
  });

  test('documents every event payload of spec.md section 8.2 with an example', () => {
    const event = document.components.schemas.ResearchEvent;
    const branches = (event.oneOf as Schema[]).map((branch) => ({
      type: branch.properties.type.const as string,
      payload: dereference<Schema>(branch.properties.payload),
    }));
    const pages = exampleValuesOf(mediaOf('GET', '/v1/research-runs/{id}/events', '200', 'application/json')) as {
      data: { type: string }[];
    }[];
    const types = pages.map((page) => page.data[0].type);

    expect(event.required).toEqual(['id', 'runId', 'type', 'payload', 'createdAt']);
    expect(types.slice().sort()).toEqual(Object.keys(EVENT_PAYLOADS).sort());
    expect(document.components.schemas.RunEventType.enum.slice().sort()).toEqual(Object.keys(EVENT_PAYLOADS).sort());
    for (const branch of branches) {
      expect([branch.type, branch.payload.required.slice().sort()]).toEqual([
        branch.type,
        EVENT_PAYLOADS[branch.type].slice().sort(),
      ]);
    }
    expect(event.properties.id.description).toContain('`after`');
  });

  test('documents each error response as a problem of a class with the status of the response', () => {
    for (const [method, path] of SPEC_ENDPOINTS) {
      for (const [status, response] of Object.entries(operationOf(method, path).responses)) {
        if (status[0] !== '4' && status[0] !== '5') continue;
        const media = dereference<ResponseObject>(response).content?.[PROBLEM_MEDIA_TYPE];
        if (media === undefined) throw new Error(`${method} ${path} ${status} has no ${PROBLEM_MEDIA_TYPE} response`);
        const schemas = problemSchemasOf(media);
        expect(schemas.length).toBeGreaterThan(0);
        expect(schemas.map((schema) => schema.allOf[1].properties.status.const)).toContain(Number(status));
        for (const example of exampleValuesOf(media) as { status: number; type: string }[]) {
          expect([example.status, schemas.map((schema) => schema.allOf[1].properties.type.const).includes(example.type)]).toEqual([
            Number(status),
            true,
          ]);
        }
      }
    }
    expect(document.components.schemas.HarnessUnavailableProblem.allOf[1].required).toEqual(['harness', 'supportedHarnesses']);
    for (const text of ['application/problem+json', '405', '`Allow`', '409']) {
      expect(document.info.description).toContain(text);
    }
  });

  test('does not document the upstream operations that spec.md section 8.3 does not list', () => {
    for (const path of Object.keys(document.paths)) {
      expect(path).not.toMatch(/\/(pulses|tasks|artifacts|actions\/pause|actions\/resume)$/);
    }
    expect(document.components.schemas.RunStatus.enum).toEqual([
      'queued',
      'running',
      'finalizing',
      'completed',
      'partial',
      'failed',
      'cancelled',
    ]);
  });
});

describe('each documented path has a handler', () => {
  test('the router has one operation for each documented operation', () => {
    const routed = API_OPERATIONS.map((entry) => [entry.method, entry.path, entry.operationId] as [string, string, string]);
    const documented = Object.entries(document.paths).flatMap(([path, item]) =>
      HTTP_METHODS.flatMap((method) => (item[method] === undefined ? [] : [[method.toUpperCase(), path, item[method]!.operationId] as [string, string, string]])),
    );

    expect(routed.sort()).toEqual(documented.sort());
  });

  test('a request that follows the document reaches the handler of each documented operation', async () => {
    const api = handler({ apiKey: API_KEY });
    const requests = API_OPERATIONS.map((entry): [string, Request] => {
      const headers: Record<string, string> = { Authorization: `Bearer ${API_KEY}` };
      const query = new URLSearchParams();
      for (const parameter of parametersOf(entry.method, entry.path)) {
        const value = String(parameter.schema?.examples?.[0] ?? parameter.schema?.default);
        if (parameter.in === 'query') query.set(parameter.name, value);
        else if (parameter.in === 'header') headers[parameter.name] = parameter.name === 'Idempotency-Key' ? VALID_KEY : value;
      }
      let body: string | undefined;
      if (operationOf(entry.method, entry.path).requestBody) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(withHarness(VALID_HARNESS));
      }
      const search = query.toString();
      const path = `${entry.path.replace('{id}', RUN_ID)}${search === '' ? '' : `?${search}`}`;
      return [`${entry.method} ${entry.path}`, call(entry.method, path, { headers, body })];
    });

    expect(await refusals(api, requests)).toEqual([]);
  });

  test('an unknown /v1 route gives an RFC 9457 problem, not a plain 404', async () => {
    const api = handler();

    for (const route of ['/v1/research-runs/run_1/actions/pause', '/v1/research-runs/run_1/pulses', '/v1/nothing', '/v1']) {
      expect([route, ...(await problemTriple(await api(call('POST', route))))]).toEqual([
        route,
        400,
        `${PROBLEM_TYPE_BASE}/bad_request`,
        'Route not found',
      ]);
    }
  });

  test('a path outside /v1 gives the unknown API version problem', async () => {
    for (const path of ['/v2/research-runs', '/research-runs']) {
      expect([path, ...(await problemTriple(await handler()(call('GET', path))))]).toEqual([
        path,
        400,
        `${PROBLEM_TYPE_BASE}/bad_request`,
        'Unknown API version',
      ]);
    }
  });
});

describe('RFC 9457 problem details', () => {
  test('each error class has one status, type and title in the runtime and in the document', async () => {
    const runtimeClasses = Object.keys(PROBLEM_STATUS);
    expect(runtimeClasses.sort()).toEqual(Object.keys(PROBLEM_CLASSES).sort());

    for (const [code, expected] of Object.entries(PROBLEM_CLASSES)) {
      const fixed = document.components.schemas[problemSchemaName(code)].allOf[1].properties;
      const response = problemResponse(new ProblemError(code as ProblemClass, 'An explanation'), '/v1/some/path');

      expect([code, fixed.type.const, fixed.title.const, fixed.status.const]).toEqual([
        code,
        `${PROBLEM_TYPE_BASE}/${code}`,
        expected.title,
        expected.status,
      ]);
      expect([code, response.status, response.headers.get('Content-Type'), await response.json()]).toEqual([
        code,
        expected.status,
        PROBLEM_MEDIA_TYPE,
        {
          type: `${PROBLEM_TYPE_BASE}/${code}`,
          title: expected.title,
          status: expected.status,
          detail: 'An explanation',
          instance: '/v1/some/path',
        },
      ]);
    }
  });

  test('each error class that a client reaches without a research run comes through HTTP', async () => {
    const openApi = handler();
    const keyedApi = handler({ apiKey: API_KEY });
    const cases: [Response, ProblemClass, string, string, [header: string, value: string | null]][] = [
      [await openApi(call('GET', '/v1/research-runs?limit=0')), 'bad_request', 'limit must be an integer between 1 and 100', '/v1/research-runs', ['Allow', null]],
      [
        await openApi(create(withHarness({ type: 'fixed_team' }))),
        'harness_unavailable',
        'This deployment cannot run the fixed_team harness. Set harness.type to massively_parallel.',
        '/v1/research-runs',
        ['Allow', null],
      ],
      [await keyedApi(call('GET', '/v1/capabilities')), 'unauthorized', 'Missing or invalid bearer key', '/v1/capabilities', ['WWW-Authenticate', 'Bearer']],
      [await openApi(call('PUT', RUN_PATH)), 'method_not_allowed', 'Method not allowed', RUN_PATH, ['Allow', 'GET, DELETE']],
      [
        await openApi(post('{}', { 'Content-Type': 'text/plain' })),
        'unsupported_media_type',
        'Content-Type must be application/json',
        '/v1/research-runs',
        ['Allow', null],
      ],
    ];
    const results: unknown[] = [];

    for (const [response, code, detail, , [header]] of cases) {
      const problem = await expectProblem(response, code, detail);
      results.push([problem.title, problem.instance, response.headers.get(header), problem.harness ?? null, problem.supportedHarnesses ?? null]);
    }
    expect(results).toEqual([
      ['Bad Request', '/v1/research-runs', null, null, null],
      ['Harness Unavailable', '/v1/research-runs', null, 'fixed_team', ['massively_parallel']],
      ['Unauthorized', '/v1/capabilities', 'Bearer', null, null],
      ['Method Not Allowed', RUN_PATH, 'GET, DELETE', null, null],
      ['Unsupported Media Type', '/v1/research-runs', null, null, null],
    ]);
  });

  test('an unexpected failure gives a 500 problem that hides the cause and logs it', async () => {
    const logged = spyOn(console, 'error').mockImplementation(() => undefined);

    const response = problemResponse(new TypeError('postgres://user:secret@db/internal'), '/v1/capabilities');

    expect([response.status, response.headers.get('Content-Type'), await response.json()]).toEqual([
      500,
      PROBLEM_MEDIA_TYPE,
      {
        type: `${PROBLEM_TYPE_BASE}/internal_error`,
        title: 'Internal Error',
        status: 500,
        detail: 'Unexpected error',
        instance: '/v1/capabilities',
      },
    ]);
    expect(logged.mock.calls).toEqual([['API request failed', expect.any(TypeError)]]);
    logged.mockRestore();
  });
});

describe('authentication', () => {
  test('requires the bearer key when the deployment has one', async () => {
    const api = handler({ apiKey: API_KEY });
    const attempts: [string, Request][] = [
      ['no key', call('GET', '/v1/capabilities')],
      ['a wrong key', call('GET', '/v1/capabilities', { headers: { Authorization: 'Bearer wrong-key-1' } })],
      ['another scheme', call('GET', '/v1/capabilities', { headers: { Authorization: 'Basic c2VjcmV0LWtleS0x' } })],
      ['a key without the scheme', call('GET', '/v1/capabilities', { headers: { Authorization: API_KEY } })],
      ['a key in the query string', call('GET', `/v1/capabilities?api_key=${API_KEY}`)],
    ];

    for (const [attempt, request] of attempts) {
      const response = await api(request);
      expect([attempt, response.status, response.headers.get('WWW-Authenticate'), (await problemOf(response)).detail]).toEqual([
        attempt,
        401,
        'Bearer',
        'Missing or invalid bearer key',
      ]);
    }
    for (const header of [`Bearer ${API_KEY}`, `bearer ${API_KEY}`]) {
      expect((await api(call('GET', '/v1/capabilities', { headers: { Authorization: header } }))).status).toBe(200);
    }
  });

  test('is open without a key, except in production', async () => {
    expect((await handler()(call('GET', '/v1/capabilities'))).status).toBe(200);

    const refused = await handler({ environment: 'production' })(call('GET', '/v1/capabilities'));
    await expectProblem(refused, 'unauthorized', `${API_KEY_VARIABLE} is required in production`);

    const keyed = handler({ apiKey: API_KEY, environment: 'production' });
    expect((await keyed(call('GET', '/v1/capabilities', { headers: { Authorization: `Bearer ${API_KEY}` } }))).status).toBe(200);
  });

  test('reads the API key and the environment from variables when the options are omitted', async () => {
    const previous = { key: process.env[API_KEY_VARIABLE], environment: process.env.NODE_ENV };

    try {
      process.env[API_KEY_VARIABLE] = 'environment-key-1';
      process.env.NODE_ENV = 'development';
      const keyed = createApiHandler();
      expect((await keyed(call('GET', '/v1/capabilities'))).status).toBe(401);
      const accepted = await keyed(call('GET', '/v1/capabilities', { headers: { Authorization: 'Bearer environment-key-1' } }));
      expect(accepted.status).toBe(200);

      delete process.env[API_KEY_VARIABLE];
      process.env.NODE_ENV = 'production';
      expect((await createApiHandler()(call('GET', '/v1/capabilities'))).status).toBe(401);
    } finally {
      if (previous.key === undefined) delete process.env[API_KEY_VARIABLE];
      else process.env[API_KEY_VARIABLE] = previous.key;
      if (previous.environment === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous.environment;
    }
  });

  test('/healthz and /v1/openapi.json answer without a key', async () => {
    const api = handler({ apiKey: API_KEY, environment: 'production' });

    for (const path of ['/healthz', '/v1/openapi.json']) {
      expect([path, (await api(call('GET', path))).status]).toEqual([path, 200]);
    }
  });
});

describe('create run requests', () => {
  test('rejects an invalid body with the rule that failed', async () => {
    const cases: [string, unknown, string][] = [
      ['invalid JSON', '{', 'Request body must be valid JSON'],
      ['a JSON array', [], 'Request body must be a JSON object'],
      ['JSON null', 'null', 'Request body must be a JSON object'],
      ['no topic', {}, 'topic is required'],
      ['a blank topic', { topic: '   ' }, 'topic is required'],
      ['a numeric topic', { topic: 5 }, 'topic is required'],
      ['the upstream depth standard', { topic: 'x', depth: 'standard' }, 'depth must be one of quick, deep'],
      ['the upstream goal cost', { topic: 'x', optimizeFor: 'cost' }, 'optimizeFor must be one of latency, balanced, quality'],
      ['a harness type instead of the harness', { topic: 'x', harness: 'massively_parallel' }, 'harness must be an object'],
      ['JSON null as the harness', { topic: 'x', harness: null }, 'harness must be an object'],
      ['a harness without a type', { topic: 'x', harness: {} }, 'harness.type is invalid'],
      ['an unknown harness type', withHarness({ type: 'swarm' }), 'harness.type is invalid'],
      ['an unknown writer mode', withHarness({ type: 'massively_parallel', reportWriterMode: 'premium' }), 'harness.reportWriterMode must be one of default, sota'],
      ['a zero count', withHarness({ type: 'massively_parallel', maxBranches: 0 }), 'harness.maxBranches must be a positive number'],
      ['a fractional count', withHarness({ type: 'massively_parallel', maxBranches: 2.5 }), 'harness.maxBranches must be an integer'],
      ['a cost as text', withHarness({ type: 'massively_parallel', maxCostUsd: '1' }), 'harness.maxCostUsd must be a positive number'],
      ['a field of another harness', withHarness({ type: 'massively_parallel', width: 4 }), 'Unknown field harness.width'],
    ];
    const api = handler();
    const problems: [string, number, string, string][] = [];

    for (const [label, body, detail] of cases) {
      problems.push([label, ...(await problemTriple(await api(create(body))))]);
    }
    expect(problems).toEqual(cases.map(([label, , detail]) => [label, 400, `${PROBLEM_TYPE_BASE}/bad_request`, detail]));
  });

  test('rejects the request fields of the upstream API that spec.md does not have', async () => {
    const api = handler();
    const fields = ['pulseDepth', 'mode', 'budgets', 'pulseMaxSources', 'clarify', 'stopWhenGoalMet', 'stopWhenExhaustedSources'];

    for (const field of fields) {
      const response = await api(create({ ...withHarness(VALID_HARNESS), [field]: 1 }));
      expect([field, ...(await problemTriple(response))]).toEqual([field, 400, `${PROBLEM_TYPE_BASE}/bad_request`, `Unknown field ${field}`]);
    }
  });

  test('a harness that this deployment cannot run gives a clear error that names the fix', async () => {
    const api = handler();
    const fix = 'Set harness.type to massively_parallel.';
    const cases: [string, unknown, string | null, string][] = [
      ['an omitted harness', { topic: 'x' }, null, 'An omitted harness selects campaign_pulses. This deployment cannot run campaign_pulses.'],
      ['an omitted harness with optimizeFor latency', { topic: 'x', optimizeFor: 'latency' }, null, 'An omitted harness selects fixed_team. This deployment cannot run fixed_team.'],
      ['an omitted harness with optimizeFor quality', { topic: 'x', optimizeFor: 'quality' }, null, 'An omitted harness selects redundant_fanout. This deployment cannot run redundant_fanout.'],
      ['auto', { topic: 'x', harness: { type: 'auto' } }, 'auto', 'The auto harness selects campaign_pulses. This deployment cannot run campaign_pulses.'],
      ...UNRUNNABLE_HARNESS_TYPES.map((type): [string, unknown, string, string] => [
        type,
        { topic: 'x', depth: 'deep', harness: { type } },
        type,
        `This deployment cannot run the ${type} harness.`,
      ]),
      ['fixed_team with its limits', { topic: 'x', harness: { type: 'fixed_team', agents: 5 } }, 'fixed_team', 'This deployment cannot run the fixed_team harness.'],
    ];
    const problems: unknown[] = [];

    for (const [, body] of cases) {
      const problem = await problemOf(await api(create(body)));
      problems.push([problem.status, problem.type, problem.title, problem.detail, problem.harness, problem.supportedHarnesses]);
    }
    expect(problems).toEqual(
      cases.map(([, , harness, reason]) => [
        400,
        `${PROBLEM_TYPE_BASE}/harness_unavailable`,
        'Harness Unavailable',
        `${reason} ${fix}`,
        harness,
        ['massively_parallel'],
      ]),
    );
  });

  test('the document states the behavior for an omitted harness', () => {
    const description = document.components.schemas.CreateResearchRunRequest.properties.harness.description;

    for (const text of ['An omitted `harness` selects `campaign_pulses` for every `depth`', '400 harness_unavailable', '`massively_parallel`']) {
      expect(description).toContain(text);
    }
  });

  test('requires an Idempotency-Key of at least 8 characters', async () => {
    const api = handler();
    const body = withHarness(VALID_HARNESS);
    const missing = await problemTriple(await api(post(JSON.stringify(body))));
    const short = await problemTriple(await api(post(JSON.stringify(body), { 'Idempotency-Key': 'short-7' })));

    expect([missing, short]).toEqual([
      [400, `${PROBLEM_TYPE_BASE}/bad_request`, 'Idempotency-Key header is required'],
      [400, `${PROBLEM_TYPE_BASE}/bad_request`, 'Idempotency-Key must be at least 8 characters'],
    ]);
    expect(await refusals(api, [['8 characters', create(body, { 'Idempotency-Key': 'eight-08' })], ['padded', create(body, { 'Idempotency-Key': '  padded-key-9  ' })]])).toEqual([]);
  });

  test('the document states the Idempotency-Key rules', () => {
    const key = dereference<Parameter>(document.components.parameters.IdempotencyKey);

    expect([key.in, key.required, key.schema?.minLength]).toEqual(['header', true, 8]);
    expect(key.description).toContain('gives `409 conflict`');
    expect(document.paths['/v1/research-runs'].post?.responses['409']).toEqual({ $ref: '#/components/responses/Conflict' });
    for (const text of ['at least 8 characters', 'A replayed create request never restarts an inactive run.']) {
      expect(document.info.description).toContain(text);
    }
  });

  test('checks the media type, then the JSON, then the body, then the key', async () => {
    const api = handler();
    const omitted = 'An omitted harness selects campaign_pulses. This deployment cannot run campaign_pulses. Set harness.type to massively_parallel.';
    // Each request has no Idempotency-Key. The response shows which check stops the request first.
    const steps: [label: string, request: Request, code: ProblemClass, detail: string][] = [
      ['invalid JSON as text/plain', post('{', { 'Content-Type': 'text/plain' }), 'unsupported_media_type', 'Content-Type must be application/json'],
      ['invalid JSON', post('{'), 'bad_request', 'Request body must be valid JSON'],
      ['a JSON array', post('[]'), 'bad_request', 'Request body must be a JSON object'],
      ['no harness', post(JSON.stringify(VALID_BODY)), 'harness_unavailable', omitted],
      ['no key', post(JSON.stringify(withHarness(VALID_HARNESS))), 'bad_request', 'Idempotency-Key header is required'],
    ];
    const results: [string, number, string, string][] = [];

    for (const [label, request] of steps) {
      results.push([label, ...(await problemTriple(await api(request)))]);
    }
    expect(results).toEqual(
      steps.map(([label, , code, detail]) => [label, PROBLEM_CLASSES[code].status, `${PROBLEM_TYPE_BASE}/${code}`, detail]),
    );
  });

  test('a valid request passes each request check', async () => {
    const api = handler();
    const bodies: [string, Record<string, unknown>][] = [
      ['the smallest valid body', withHarness(VALID_HARNESS)],
      ['each optional field', { topic: 'x', depth: 'deep', optimizeFor: 'latency', harness: { ...VALID_HARNESS, reportWriterMode: 'default', maxBranches: 8, maxCostUsd: 0.5 } }],
    ];

    expect(await refusals(api, bodies.map(([label, body]): [string, Request] => [label, create(body)]))).toEqual([]);
  });
});

describe('event cursor and page limit', () => {
  test('applies the upstream rules for after and limit at the events operation', async () => {
    const api = handler();
    const events = (query: string) => call('GET', `${RUN_PATH}/events${query === '' ? '' : `?${query}`}`);
    const afterValues = ['-1', '1.5', '12x', '1e3', ' 5', '5 ', '+5', 'abc', '9007199254740993'];
    const limitValues = ['0', '101', '-1', '2.5', '1e2', 'abc'];
    const refused: [string, string][] = [];
    // The encoding keeps a space or a plus sign in the value. The URL parser removes a trailing space.
    const query = (name: string, value: string) => `${name}=${encodeURIComponent(value)}`;

    for (const value of afterValues) refused.push([value, (await problemTriple(await api(events(query('after', value)))))[2]]);
    for (const value of limitValues) refused.push([value, (await problemTriple(await api(events(query('limit', value)))))[2]]);
    expect(refused).toEqual([
      ...afterValues.map((value): [string, string] => [value, 'after must be a non-negative integer']),
      ...limitValues.map((value): [string, string] => [value, 'limit must be an integer between 1 and 100']),
    ]);
    expect(await refusals(api, ['', 'after=0', 'after=1&limit=1', 'after=14&limit=100', 'after=&limit='].map((query) => [query, events(query)]))).toEqual([]);
  });

  test('applies limit at the list operation and the cursor at the stream', async () => {
    const api = handler();
    const refused = [
      ['list limit=0', ...(await problemTriple(await api(call('GET', '/v1/research-runs?limit=0'))))],
      ['stream Last-Event-ID: x', ...(await problemTriple(await api(call('GET', `${RUN_PATH}/stream`, { headers: { 'Last-Event-ID': 'x' } }))))],
      ['stream after=-1', ...(await problemTriple(await api(call('GET', `${RUN_PATH}/stream?after=-1`))))]
    ];

    expect(refused).toEqual([
      ['list limit=0', 400, `${PROBLEM_TYPE_BASE}/bad_request`, 'limit must be an integer between 1 and 100'],
      ['stream Last-Event-ID: x', 400, `${PROBLEM_TYPE_BASE}/bad_request`, 'Last-Event-ID must be a non-negative integer'],
      ['stream after=-1', 400, `${PROBLEM_TYPE_BASE}/bad_request`, 'after must be a non-negative integer'],
    ]);
    expect(await refusals(api, [
      ['list limit=100', call('GET', '/v1/research-runs?limit=100')],
      ['stream with both cursors', call('GET', `${RUN_PATH}/stream?after=14`, { headers: { 'Last-Event-ID': '14' } })],
    ])).toEqual([]);
  });

  test('keeps the field names of the /v1 resources that the upstream record lists', () => {
    const schemas = document.components.schemas;
    const required = (name: string) => schemas[name].required;

    expect(Object.keys(schemas.ResearchRun.properties)).toEqual(
      expect.arrayContaining(['id', 'kind', 'status', 'topic', 'params', 'usage', 'createdAt', 'updatedAt', 'deadlineAt', 'stopReason', 'links']),
    );
    expect(required('ResearchRunLinks')).toEqual(expect.arrayContaining(['self', 'report']));
    expect(required('RunUsage')).toEqual(expect.arrayContaining(['inputTokens', 'outputTokens', 'cacheReadTokens', 'estimatedCostUsd', 'sources', 'models']));
    expect(required('ResearchRunReport')).toEqual(['id', 'status', 'report', 'verificationStatus', 'links']);
    expect(required('ResearchEvent')).toEqual(['id', 'runId', 'type', 'payload', 'createdAt']);
    expect([required('ResearchRunList'), required('SourceList')]).toEqual([expect.arrayContaining(['data']), ['data']]);
    expect(schemas.Source.required).not.toContain('contentRef');
    expect(schemaOf(mediaOf('POST', '/v1/research-runs/{id}/actions/finalize', '200', 'application/json'))).toBe(schemas.ResearchRunReport);
    expect(schemaOf(mediaOf('POST', '/v1/research-runs/{id}/actions/cancel', '200', 'application/json'))).toBe(schemas.ResearchRun);
    expect(Object.keys(operationOf('DELETE', '/v1/research-runs/{id}').responses)).toEqual(['204', '400', '401', '404', '500']);
  });

  test('documents the limits of a request with the limits of the contract of the service, and each cursor with the limit of the parser', () => {
    const { schemas } = document.components;
    const parameterOf = (name: string): Parameter => dereference<Parameter>(document.components.parameters[name]);
    const topic = schemas.CreateResearchRunRequest.properties.topic;
    const key = parameterOf('IdempotencyKey').schema!;
    const runId = parameterOf('RunId').schema!;

    // JSON Schema `maxLength` counts Unicode code points, as the contract does.
    expect([topic.maxLength, key.minLength, key.maxLength, runId.maxLength]).toEqual([
      CONTRACT_LIMITS.topicChars,
      CONTRACT_LIMITS.idempotencyKeyMinChars,
      CONTRACT_LIMITS.idempotencyKeyMaxChars,
      CONTRACT_LIMITS.idChars,
    ]);
    for (const text of ['counts Unicode code points', '400 bad_request']) {
      expect(topic.description).toContain(text);
    }
    expect(parameterOf('RunId').description).toContain('`runId`');

    // The event cursor is a safe integer. A larger value is not exact in JavaScript, so the parser refuses it.
    const largest = '9007199254740991';
    for (const name of ['After', 'LastEventId']) {
      const { schema, description } = parameterOf(name);
      if (name === 'After') expect(schema?.maximum).toBe(Number.MAX_SAFE_INTEGER);
      expect([name, description?.includes(largest)]).toEqual([name, true]);
    }
    expect(parseEventCursor(largest, 'after', 'Last-Event-ID')).toBe(Number.MAX_SAFE_INTEGER);
    for (const value of ['9007199254740992', '-1', '1.5', 'x']) {
      expect(() => parseEventCursor(value, 'after', 'Last-Event-ID')).toThrow('must be a non-negative integer');
    }
  });

  test('documents 400 bad_request at each operation that has the run in its path', () => {
    // A path parameter `id` that is too long is a bad request at the member `runId`.
    const withRun = SPEC_ENDPOINTS.filter(([, path]) => path.includes('{id}'));
    expect(withRun.length).toBe(8);

    for (const [method, path] of withRun) {
      expect([path, operationOf(method, path).responses[400]], path).toEqual([path, { $ref: '#/components/responses/BadRequest' }]);
    }
  });

  test('the run requires each member of the snapshot of the service, and no member is optional', () => {
    const run = document.components.schemas.ResearchRun;
    const required = (name: string) => document.components.schemas[name].required;

    expect(run.required).toEqual([
      'id', 'kind', 'status', 'phase', 'topic', 'params', 'createdAt', 'updatedAt', 'deadlineAt', 'stopReason', 'eventWatermark',
      'findings', 'stats', 'limits', 'timings', 'coverage', 'usage', 'links',
    ]);
    expect(Object.keys(run.properties).filter((member) => !run.required.includes(member))).toEqual([]);
    // Each of the five members is the schema that the service validates in the snapshot.
    for (const [member, schema] of [['limits', 'RunLimits'], ['timings', 'RunTimings'], ['coverage', 'RunCoverage'], ['usage', 'RunUsage']] as const) {
      expect(run.properties[member], member).toEqual({ $ref: `#/components/schemas/${schema}` });
    }
    expect(required('RunUsage')).toEqual(expect.arrayContaining(['reportedCostUsd', 'estimatedCostUsd', 'uncertainCostUsd', 'pendingReservationCostUsd']));
  });
});

describe('the member path of a bad request', () => {
  test('a bad request about one value of the request names that value with a name of the document', async () => {
    const api = handler();
    const cases: [label: string, request: Request, path: string][] = [
      ['no topic', create({}), 'topic'],
      ['a blank topic', create({ topic: '   ' }), 'topic'],
      ['a numeric topic', create({ topic: 5 }), 'topic'],
      ['the depth', create({ topic: 'x', depth: 'standard' }), 'depth'],
      ['the goal', create({ topic: 'x', optimizeFor: 'cost' }), 'optimizeFor'],
      ['a harness that is text', create({ topic: 'x', harness: 'massively_parallel' }), 'harness'],
      ['a harness without a type', create({ topic: 'x', harness: {} }), 'harness.type'],
      ['an unknown harness type', create(withHarness({ type: 'swarm' })), 'harness.type'],
      ['a writer mode', create(withHarness({ type: 'massively_parallel', reportWriterMode: 'premium' })), 'harness.reportWriterMode'],
      ['a limit of the harness', create(withHarness({ type: 'massively_parallel', maxCostUsd: '1' })), 'harness.maxCostUsd'],
      ['a count of the harness', create(withHarness({ type: 'massively_parallel', maxBranches: 2.5 })), 'harness.maxBranches'],
      ['an unknown field of the harness', create(withHarness({ type: 'massively_parallel', width: 4 })), 'harness.width'],
      ['an unknown field of the body', create({ ...withHarness(VALID_HARNESS), mode: 'fast' }), 'mode'],
      ['no Idempotency-Key', post(JSON.stringify(withHarness(VALID_HARNESS))), 'idempotencyKey'],
      ['a short Idempotency-Key', post(JSON.stringify(withHarness(VALID_HARNESS)), { 'Idempotency-Key': 'short-7' }), 'idempotencyKey'],
      ['the limit of a page', call('GET', '/v1/research-runs?limit=0'), 'limit'],
      ['the limit of a page of events', call('GET', `${RUN_PATH}/events?limit=101`), 'limit'],
      ['after', call('GET', `${RUN_PATH}/events?after=-1`), 'after'],
      ['after at the stream', call('GET', `${RUN_PATH}/stream?after=-1`), 'after'],
      ['Last-Event-ID', call('GET', `${RUN_PATH}/stream`, { headers: { 'Last-Event-ID': 'x' } }), 'lastEventId'],
    ];
    const refused: [string, number, string, string | undefined, boolean][] = [];

    for (const [label, request] of cases) {
      const response = await api(request);
      const body = await problemOf(response);
      refused.push([label, response.status, body.type, body.path, 'issues' in body]);
    }
    // These refusals come from the checks of the adapter, so the problem has `path` and no `issues` of a schema.
    expect(refused).toEqual(cases.map(([label, , path]): [string, number, string, string, boolean] => [label, 400, `${PROBLEM_TYPE_BASE}/bad_request`, path, false]));
  });

  test('the member is absent when the error is about the whole body or the whole request', async () => {
    const api = handler();
    const cases: [label: string, request: Request, status: number][] = [
      ['a body that is not JSON', post('{'), 400],
      ['a JSON array', post('[]'), 400],
      ['another media type', post('{}', { 'Content-Type': 'text/plain' }), 415],
      ['an unknown route', call('GET', `${RUN_PATH}/unknown`), 400],
      ['an unknown API version', call('GET', '/v2/research-runs'), 400],
      ['an unsupported method', call('PATCH', RUN_PATH), 405],
    ];
    const answered: [string, number, string][] = [];

    for (const [label, request] of cases) {
      const response = await api(request);
      const body = await problemOf(response);
      answered.push([label, response.status, 'path' in body ? body.path : 'absent']);
    }
    expect(answered).toEqual(cases.map(([label, , status]): [string, number, string] => [label, status, 'absent']));
  });

  test('the document states the name of a header in the member', () => {
    const path = document.components.schemas.BadRequestProblem.allOf[1].properties.path;

    expect(path.type).toBe('string');
    for (const text of [
      'The member is absent when the error is not about one value',
      '`idempotencyKey` for `Idempotency-Key`',
      '`lastEventId` for `Last-Event-ID`',
      'A path parameter `id` that is too long gives `runId`',
    ]) {
      expect(path.description).toContain(text);
    }
  });
});

describe('no breaking change', () => {
  test('/healthz and /v1/capabilities answer as before', async () => {
    const api = handler();
    const health = await api(call('GET', '/healthz'));
    const capabilities = await api(call('GET', '/v1/capabilities'));

    expect([health.status, health.headers.get('Content-Type'), await health.json()]).toEqual([
      200,
      'application/json;charset=utf-8',
      { ok: true, service: 'deep-sprinter' },
    ]);
    expect([capabilities.status, capabilities.headers.get('Content-Type')]).toEqual([200, 'application/json;charset=utf-8']);

    // The variables of the deployment set the model and the writer modes. `.env.example` has a value for each.
    const body = await capabilities.json();
    expect(Object.keys(body).sort()).toEqual(['defaultWriterLabel', 'limits', 'sotaAvailable', 'writerModes']);
    expect(body.defaultWriterLabel).toBe(process.env.RESEARCH_MODEL ?? 'qwen-3.8-27b');
    expect(body.writerModes.includes('default')).toBe(true);
    expect(body.sotaAvailable).toBe(body.writerModes.includes('sota'));
    expect(Object.keys(body.limits).sort()).toEqual(['deep', 'fast']);
    expect(Object.keys(body.limits.fast).sort()).toEqual(['evidenceDeadlineMs', 'maxCostUsd', 'maxWallClockMs']);
    expect(body.limits).toMatchObject({ fast: { maxWallClockMs: 60_000 }, deep: { maxWallClockMs: 120_000 } });
  });
});
