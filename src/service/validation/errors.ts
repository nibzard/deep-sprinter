import { z } from 'zod';

const STRUCTURAL_REASONS = [
  'invalid_type',
  'invalid_value',
  'unrecognized_keys',
  'too_big',
  'too_small',
  'invalid_format',
] as const;

/** Every reason a public contract value can be rejected for. */
export const CONTRACT_ISSUE_REASONS = [
  // Structural problems: a wrong type, an unknown enum value or key, a bound, a malformed date-time.
  ...STRUCTURAL_REASONS,
  // A tagged value outside its closed set: an unknown visual kind, harness type or run event type.
  'invalid_discriminator',
  // Contract rules.
  'blank_text', // Required text without a visible character.
  'invalid_url', // Not an absolute http or https URL, or it has whitespace, control or invisible characters.
  'unsafe_uri_scheme', // A link scheme other than http and https, such as `javascript:` or `data:`.
  'url_with_credentials', // A link with an embedded user name or password.
  'row_width_mismatch', // A table row with a cell count that differs from the column count.
  'provenance_shape_mismatch', // A cell provenance grid with a row count that differs from the table.
  'inconsistent_fields', // Fields that contradict each other.
] as const;

export type ContractIssueReason = (typeof CONTRACT_ISSUE_REASONS)[number];

export interface ContractIssue {
  /** Location of the rejected value, for example `visual.points[2].value`. Empty for the whole payload. */
  path: string;
  /** Stable reason code. */
  reason: ContractIssueReason;
  /** Human-readable explanation. */
  message: string;
}

/** The input or the output of a public contract does not agree with its schema. */
export class ContractValidationError extends Error {
  readonly issues: readonly ContractIssue[];

  constructor(issues: readonly ContractIssue[]) {
    super(issues.map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message)).join('; '));
    this.name = 'ContractValidationError';
    this.issues = issues;
  }
}

export type ContractParseResult<Output> =
  | { success: true; data: Output }
  | { success: false; error: ContractValidationError };

/** Parses `input` with a contract schema and returns the typed error in the result. It does not throw. */
export function safeParseContract<Output>(schema: z.ZodType<Output>, input: unknown): ContractParseResult<Output> {
  const result = schema.safeParse(input);
  if (result.success) return { success: true, data: result.data };
  return { success: false, error: new ContractValidationError(toContractIssues(result.error.issues)) };
}

/** Parses `input` with a contract schema and throws a `ContractValidationError` when the schema rejects it. */
export function parseContract<Output>(schema: z.ZodType<Output>, input: unknown): Output {
  const result = safeParseContract(schema, input);
  if (!result.success) throw result.error;
  return result.data;
}

const REASONS: ReadonlySet<string> = new Set(CONTRACT_ISSUE_REASONS);

function toContractIssues(issues: readonly z.core.$ZodIssue[]): ContractIssue[] {
  // Several schema branches can report the same problem, for example both sides of an intersection.
  const unique = new Map<string, ContractIssue>();
  for (const issue of issues) {
    const contractIssue: ContractIssue = {
      path: formatPath(issue.path),
      reason: reasonOf(issue),
      message: issue.message,
    };
    unique.set(`${contractIssue.path}|${contractIssue.reason}|${contractIssue.message}`, contractIssue);
  }
  return [...unique.values()];
}

/** Codes the contract schemas do not produce are reported as `invalid_value`. */
function reasonOf(issue: z.core.$ZodIssue): ContractIssueReason {
  // Zod reports a value that matches no member of a discriminated union as `invalid_union` with the discriminator.
  if (issue.code === 'invalid_union') return 'discriminator' in issue ? 'invalid_discriminator' : 'invalid_value';
  const reason = issue.code === 'custom' ? issue.params?.reason : issue.code;
  return REASONS.has(reason) ? (reason as ContractIssueReason) : 'invalid_value';
}

function formatPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>(
    (result, segment) =>
      typeof segment === 'number' ? `${result}[${segment}]` : result ? `${result}.${String(segment)}` : String(segment),
    '',
  );
}
