/** Token counts that a provider reported for one call. A member is absent when the provider did not report it. */
export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  /** Reasoning tokens. They are a part of `outputTokens`, not an addition to it. */
  reasoningTokens?: number;
}

/**
 * What a call reserves before the adapter sends it (spec.md §7.2).
 * Money is an integer count of millionths of one USD, so that a sum of charges is exact and never depends on
 * the order of the attempts.
 */
export interface ReservationAmounts {
  costMicroUsd: number;
  /** Billable API calls that the reservation covers. One call reserves one request. */
  requests: number;
  /** Input tokens that the provider admits, when it admits by tokens. */
  inputTokens?: number;
  /** Output tokens that the reservation covers, for example the requested maximum completion tokens. */
  outputTokens?: number;
}

/**
 * How the charge of a settled attempt is known.
 * - `reported`: the provider stated the charge.
 * - `estimated`: the provider stated no charge. The adapter computed the charge from usage and a price list.
 * - `uncertain`: the call reached the provider and its charge is unknown, for example after a timeout. The cost is
 *   the amount that was reserved. It stays in the budget until a reconciliation replaces it.
 * - `none`: nothing can be charged. The provider stated no charge, the adapter has no estimate and nothing was
 *   reserved, or the request was not sent.
 */
export type ChargeKind = 'reported' | 'estimated' | 'uncertain' | 'none';

export interface Charge {
  readonly kind: ChargeKind;
  readonly costMicroUsd: number;
}

export const MICRO_USD_PER_USD = 1_000_000;

/** A charge in micro-USD as a number of USD, as the `/v1` contract publishes it. */
export function microUsdToUsd(microUsd: number): number {
  return microUsd / MICRO_USD_PER_USD;
}

/** A number of USD as whole micro-USD. The value rounds to the nearest micro-USD. */
export function usdToMicroUsd(usd: number): number {
  return Math.round(usd * MICRO_USD_PER_USD);
}

/** `true` for a count or an amount in micro-USD: a safe integer of zero or more. */
export function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export interface ChargeInput {
  /** `true` when the request reached the provider. */
  sent: boolean;
  reservedMicroUsd: number;
  reportedCostMicroUsd?: number;
  estimatedCostMicroUsd?: number;
}

/**
 * The charge of a settled attempt (spec.md §7.2). A reported charge replaces an estimate. A call that reached the
 * provider and stated no charge keeps its reservation as an uncertain charge, so the budget stays conservative.
 */
export function settleCharge(input: ChargeInput): Charge {
  const { sent, reservedMicroUsd } = input;
  if (!sent) return { kind: 'none', costMicroUsd: 0 };
  if (input.reportedCostMicroUsd !== undefined) return { kind: 'reported', costMicroUsd: input.reportedCostMicroUsd };
  if (input.estimatedCostMicroUsd !== undefined) return { kind: 'estimated', costMicroUsd: input.estimatedCostMicroUsd };
  if (reservedMicroUsd > 0) return { kind: 'uncertain', costMicroUsd: reservedMicroUsd };
  return { kind: 'none', costMicroUsd: 0 };
}
