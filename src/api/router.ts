import { requireApiPrincipal, type ApiAuth, type ApiPrincipal } from './auth';
import { ProblemError, problemResponse } from './problems';

export interface ApiOperation<Id extends string = string> {
  method: string;
  /** Path template in the form that the OpenAPI document uses, for example `/v1/research-runs/{id}`. */
  path: string;
  operationId: Id;
  /** A public operation answers without an API key. */
  isPublic: boolean;
}

function operation<Id extends string>(method: string, path: string, operationId: Id, isPublic = false): ApiOperation<Id> {
  return { method, path, operationId, isPublic };
}

/** One entry for each operation of `openapi.json`. The order sets the value of the `Allow` header. */
export const API_OPERATIONS = [
  operation('GET', '/healthz', 'getHealth', true),
  operation('GET', '/v1/openapi.json', 'getOpenApiDocument', true),
  operation('GET', '/v1/capabilities', 'getCapabilities'),
  operation('GET', '/v1/research-runs', 'listRuns'),
  operation('POST', '/v1/research-runs', 'createRun'),
  operation('GET', '/v1/research-runs/{id}', 'getRun'),
  operation('DELETE', '/v1/research-runs/{id}', 'deleteRun'),
  operation('GET', '/v1/research-runs/{id}/sources', 'listSources'),
  operation('GET', '/v1/research-runs/{id}/events', 'listEvents'),
  operation('GET', '/v1/research-runs/{id}/stream', 'streamRunEvents'),
  operation('GET', '/v1/research-runs/{id}/report', 'getReport'),
  operation('POST', '/v1/research-runs/{id}/actions/finalize', 'finalizeRun'),
  operation('POST', '/v1/research-runs/{id}/actions/cancel', 'cancelRun'),
] as const;

export type OperationId = (typeof API_OPERATIONS)[number]['operationId'];

export interface RouteContext {
  request: Request;
  url: URL;
  /** Values of the path parameters by name. */
  params: Record<string, string>;
  principal: ApiPrincipal;
}

export type RouteHandlers = {
  [Id in OperationId]: (context: RouteContext) => Response | Promise<Response>;
};

const NO_PRINCIPAL: ApiPrincipal = { ownerId: 'default' };

interface PathMatch {
  operation: (typeof API_OPERATIONS)[number];
  params: Record<string, string>;
}

function pathSegments(path: string): string[] {
  return path.split('/').filter(Boolean);
}

function matchPath(template: string, segments: string[]): Record<string, string> | null {
  const parts = pathSegments(template);
  if (parts.length !== segments.length) return null;

  const params: Record<string, string> = {};
  for (const [index, part] of parts.entries()) {
    if (part.startsWith('{') && part.endsWith('}')) params[part.slice(1, -1)] = segments[index];
    else if (part !== segments[index]) return null;
  }
  return params;
}

function badRequest(detail: string, pathname: string): Response {
  return problemResponse(new ProblemError('bad_request', detail), pathname);
}

/**
 * Matches the request, checks the API key and calls the handler of the operation.
 * A path outside `/v1` is an unknown API version. The API key is checked before
 * the router reports an unknown route or an unsupported method below `/v1`.
 */
export async function dispatchRequest(
  request: Request,
  url: URL,
  handlers: RouteHandlers,
  auth: ApiAuth,
): Promise<Response> {
  const segments = pathSegments(url.pathname);
  const matches: PathMatch[] = API_OPERATIONS.flatMap((candidate) => {
    const params = matchPath(candidate.path, segments);
    return params === null ? [] : [{ operation: candidate, params }];
  });

  const isPublicPath = matches.some(({ operation }) => operation.isPublic);
  if (segments[0] !== 'v1' && !isPublicPath) return badRequest('Unknown API version', url.pathname);

  const principal = isPublicPath ? NO_PRINCIPAL : requireApiPrincipal(request, auth);
  const match = matches.find(({ operation }) => operation.method === request.method);

  if (match === undefined) {
    if (matches.length === 0) return badRequest('Route not found', url.pathname);
    const allowed = matches.map(({ operation }) => operation.method);
    const problem = new ProblemError('method_not_allowed', 'Method not allowed', {}, { Allow: allowed.join(', ') });
    return problemResponse(problem, url.pathname);
  }

  return handlers[match.operation.operationId]({ request, url, params: match.params, principal });
}
