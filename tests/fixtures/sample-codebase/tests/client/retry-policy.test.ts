import { describe, expect, it, vi } from "vitest";

import {
  calculateRetryDelay,
  parseRetryAfterMilliseconds,
  requestWithRetry,
} from "../../src/client/retry-policy.js";

function response(status: number, retryAfter: string | null = null) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => (name.toLowerCase() === "retry-after" ? retryAfter : null) },
  };
}

describe("calculateRetryDelay", () => {
  it("uses deterministic full jitter below the exponential cap", () => {
    expect(calculateRetryDelay(3, 100, 10_000, () => 0.25)).toBe(200);
  });
});

describe("parseRetryAfterMilliseconds", () => {
  it("parses delta seconds used by rate-limited responses", () => {
    expect(parseRetryAfterMilliseconds("2")).toBe(2_000);
  });
});

describe("requestWithRetry", () => {
  it("honors Retry-After for HTTP 429 before retrying", async () => {
    const sleep = vi.fn(async () => undefined);
    const operation = vi
      .fn<() => Promise<ReturnType<typeof response>>>()
      .mockResolvedValueOnce(response(429, "3"))
      .mockResolvedValueOnce(response(200));

    await expect(requestWithRetry(operation, { sleep })).resolves.toMatchObject({ status: 200 });
    expect(sleep).toHaveBeenCalledWith(3_000);
  });
});
