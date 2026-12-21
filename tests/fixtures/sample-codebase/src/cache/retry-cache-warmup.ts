export interface CacheWarmer {
  warmPartition(partition: string): Promise<void>;
}

/**
 * A deliberately similar local retry loop. It uses fixed delays and has no HTTP
 * status, Retry-After, exponential backoff, rate limiting, or jitter behavior.
 */
export async function retryCacheWarmup(
  partition: string,
  cache: CacheWarmer,
  pause: (milliseconds: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await cache.warmPartition(partition);
      return;
    } catch (error) {
      if (attempt === 2) throw error;
      await pause(50);
    }
  }
}
