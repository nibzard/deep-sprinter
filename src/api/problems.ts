const PROBLEM_TYPE_BASE = 'https://durable-researcher.local/problems';

export const PROBLEM_STATUS = {
  bad_request: 400,
  unauthorized: 401,
  harness_unavailable: 400,
  not_found: 404,
  method_not_allowed: 405,
  conflict: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  too_many_requests: 429,
  internal_error: 500,
} as const;

export type ProblemCode = keyof typeof PROBLEM_STATUS;

export class ProblemError extends Error {
  constructor(
    readonly code: ProblemCode,
    detail: string,
    readonly extensions: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(detail);
    this.name = 'ProblemError';
  }

  get status(): number {
    return PROBLEM_STATUS[this.code];
  }

  get type(): string {
    return `${PROBLEM_TYPE_BASE}/${this.code}`;
  }

  get title(): string {
    return this.code
      .split('_')
      .map((word) => word[0].toUpperCase() + word.slice(1))
      .join(' ');
  }
}

export function problemResponse(error: unknown, instance: string): Response {
  const problem = error instanceof ProblemError ? error : unexpectedProblem(error);
  const body = {
    type: problem.type,
    title: problem.title,
    status: problem.status,
    detail: problem.message,
    instance,
    ...problem.extensions,
  };
  return new Response(JSON.stringify(body), {
    status: problem.status,
    headers: { 'Content-Type': 'application/problem+json', ...problem.headers },
  });
}

function unexpectedProblem(error: unknown): ProblemError {
  console.error('API request failed', error);
  return new ProblemError('internal_error', 'Unexpected error');
}
