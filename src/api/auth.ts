import { createHash, timingSafeEqual } from 'node:crypto';
import { ProblemError } from './problems';

export const API_KEY_VARIABLE = 'DEEP_SPRINTER_API_KEY';

const UNAUTHORIZED_HEADERS = { 'WWW-Authenticate': 'Bearer' };

export interface ApiPrincipal {
  ownerId: string;
}

export interface ApiAuth {
  /** `null` when the deployment has no API key. */
  apiKey: string | null;
  /** A production deployment refuses each request when it has no API key. */
  production: boolean;
}

export function requireApiPrincipal(request: Request, auth: ApiAuth): ApiPrincipal {
  if (auth.apiKey === null) {
    if (auth.production) {
      throw new ProblemError(
        'unauthorized',
        `${API_KEY_VARIABLE} is required in production`,
        {},
        UNAUTHORIZED_HEADERS,
      );
    }
    return { ownerId: 'default' };
  }

  const presented = bearerCredentials(request);
  if (presented === null || !sameSecret(presented, auth.apiKey)) {
    throw new ProblemError('unauthorized', 'Missing or invalid bearer key', {}, UNAUTHORIZED_HEADERS);
  }
  return { ownerId: 'default' };
}

function bearerCredentials(request: Request): string | null {
  const header = request.headers.get('Authorization');
  if (header === null) return null;
  const scheme = /^(\S+)\s+(.*)$/s.exec(header);
  if (scheme === null || scheme[1].toLowerCase() !== 'bearer') return null;
  return scheme[2];
}

function sameSecret(presented: string, expected: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}
