export const DEFAULT_MAX_ATTEMPTS = 5;
export const BASE_RETRY_DELAY_MS = 200;
export const MAX_RETRY_DELAY_MS = 10_000;

export interface RetryableResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: { get(name: string): string | null };
}

export interface RetryOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly random?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly clock?: () => Date;
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/**
 * Return the server-requested pause in milliseconds for either Retry-After
 * seconds or an HTTP date. Invalid and past values deliberately return null.
 */
export function parseRetryAfterMilliseconds(
  value: string | null,
  now: Date = new Date(),
): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const retryAt = Date.parse(value);
  if (Number.isNaN(retryAt)) return null;
  return Math.max(0, retryAt - now.getTime());
}

/**
 * Capped exponential backoff with full jitter. Jitter was added to keep a fleet
 * of rate-limited clients from retrying in a synchronized thundering herd.
 */
export function calculateRetryDelay(
  retryNumber: number,
  baseDelayMs = BASE_RETRY_DELAY_MS,
  maxDelayMs = MAX_RETRY_DELAY_MS,
  random: () => number = Math.random,
): number {
  const exponentialCap = Math.min(maxDelayMs, baseDelayMs * 2 ** retryNumber);
  return Math.floor(exponentialCap * clampRandom(random()));
}

/** Run a request with Retry-After support and exponential full-jitter fallback. */
export async function requestWithRetry<T extends RetryableResponse>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const sleep = options.sleep ?? delay;
  let lastError: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const response = await operation(attempt);
      if (response.ok || !isRetryableStatus(response.status)) return response;
      lastError = new Error(`Retryable HTTP status ${response.status}`);

      if (attempt + 1 < maxAttempts) {
        const retryAfter = parseRetryAfterMilliseconds(
          response.headers.get("retry-after"),
          options.clock?.() ?? new Date(),
        );
        const jitteredBackoff = calculateRetryDelay(
          attempt,
          options.baseDelayMs,
          options.maxDelayMs,
          options.random,
        );
        await sleep(Math.min(options.maxDelayMs ?? MAX_RETRY_DELAY_MS, retryAfter ?? jitteredBackoff));
      }
    } catch (error) {
      lastError = error;
      if (attempt + 1 < maxAttempts) {
        await sleep(
          calculateRetryDelay(
            attempt,
            options.baseDelayMs,
            options.maxDelayMs,
            options.random,
          ),
        );
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Request exhausted its retry budget");
}

function clampRandom(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(0.999_999, Math.max(0, value));
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
