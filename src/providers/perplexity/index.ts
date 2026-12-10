// ABOUTME: The Perplexity decision adapter: the System One protocol of the Jev adapter on the endpoint of the Perplexity Decisions API, behind a limiter of the rate.
// ABOUTME: The build makes it with `createPerplexityDecisionProvider`. It names the versioned model, and it sends at most the limit of the provider in each window.
import { createSystemOneDecisionProvider, type JevTransport, type SystemOneDecisionProvider, type SystemOneOptions } from '../jev/index';
import { createRateLimiter, type RateLimiter } from '../rate-limit';
import { MEASURED_PERPLEXITY_CALIBRATION, MEASURED_PERPLEXITY_CONFIGURATION, PERPLEXITY_PROVIDER, PERPLEXITY_RATE } from './contract';

export {
  MEASURED_PERPLEXITY_CALIBRATION,
  MEASURED_PERPLEXITY_CONFIGURATION,
  PERPLEXITY_DECIDER,
  PERPLEXITY_MODELS,
  PERPLEXITY_PROVIDER,
  PERPLEXITY_RATE,
  perplexityModelOf,
  unknownPerplexityModelMessage,
} from './contract';

/** A decision provider on the endpoint of the Perplexity Decisions API. */
export type PerplexityDecisionProvider = SystemOneDecisionProvider<typeof PERPLEXITY_PROVIDER>;

export interface PerplexityOptions extends SystemOneOptions {
  /** The key of the account of the provider. The adapter sends it in the header `authorization` and states it nowhere else. */
  readonly apiKey: string;
  /**
   * The limiter of the rate of the provider. The limit is that of the organization, so the adapters of one process share
   * one limiter. Without it, the adapter makes one at the limit of the provider.
   */
  readonly rateLimiter?: RateLimiter;
}

/**
 * Makes the decision provider Perplexity. It has the rules of `createJevDecisionProvider`: each request goes through the
 * attempt ledger, and a decision is certain only when the response names the model of the calibration and the strength of
 * the answer is at or above the cutoff of its type. Without a configuration and a calibration, the adapter uses those of
 * the measurement of `pplx-decider-v1.2`, and never those of Jev. Each request waits in the limiter before it goes.
 */
export function createPerplexityDecisionProvider(options: PerplexityOptions): PerplexityDecisionProvider {
  const { apiKey, rateLimiter: given } = options;
  const rateLimiter = given ?? createRateLimiter(PERPLEXITY_RATE.limit, PERPLEXITY_RATE.windowMs, options.now);
  const send: JevTransport = options.fetch ?? ((endpoint, init) => globalThis.fetch(endpoint, init));
  return createSystemOneDecisionProvider(
    PERPLEXITY_PROVIDER,
    'Perplexity',
    {
      apiKey,
      ledger: options.ledger,
      now: options.now,
      configuration: options.configuration ?? MEASURED_PERPLEXITY_CONFIGURATION,
      calibration: options.calibration ?? MEASURED_PERPLEXITY_CALIBRATION,
      requestIdHeader: 'x-request-id',
      fetch: rateLimiter.wrap(send),
    },
    true,
  );
}
