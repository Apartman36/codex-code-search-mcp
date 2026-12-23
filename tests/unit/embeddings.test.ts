import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/config/config.js';
import {
  assertCompatibleFingerprint,
  assertEmbeddingFingerprint,
  createEmbeddingFingerprint,
  embeddingFingerprintId,
  fingerprintsEqual
} from '../../src/embeddings/embedding-fingerprint.js';
import { normalizeVector, validateEmbeddingBatch } from '../../src/embeddings/embedding-provider.js';
import { OpenRouterEmbeddingProvider } from '../../src/embeddings/openrouter-embedding-provider.js';
import {
  HttpStatusError,
  isTransientError,
  retryAfterMs,
  withRetry
} from '../../src/embeddings/retry.js';
import type { EmbeddingFingerprint } from '../../src/types.js';

function fingerprint(overrides: Partial<EmbeddingFingerprint> = {}): EmbeddingFingerprint {
  return createEmbeddingFingerprint({
    provider: 'local',
    model: 'unit/model',
    revision: 'unit-revision',
    dimension: 3,
    dtype: 'float32',
    normalized: true,
    queryPrefix: '',
    documentPrefix: '',
    ...overrides
  });
}

function openRouterConfig(
  overrides: Partial<Omit<AppConfig['openRouter'], 'allowPaidFallback'>> = {}
): AppConfig['openRouter'] {
  return {
    apiKey: 'TEST_ONLY_OPENROUTER_VALUE_0123456789',
    configured: true,
    baseUrl: 'https://openrouter.example/api/v1',
    embeddingModel: 'nvidia/nemotron-3-embed-1b:free',
    allowPaidFallback: false,
    rerankMode: 'off',
    rerankModel: 'nvidia/llama-nemotron-rerank-vl-1b-v2:free',
    sourceTransmissionDefault: 'deny',
    ...overrides
  };
}

function vector(first: number, second = 0): number[] {
  const result = Array.from({ length: 2_048 }, () => 0);
  result[0] = first;
  result[1] = second;
  return result;
}

function requestJson(init: RequestInit | undefined): unknown {
  if (typeof init?.body !== 'string') throw new Error('Expected a JSON string request body.');
  return JSON.parse(init.body) as unknown;
}

describe('embedding fingerprints', () => {
  it('creates deterministic IDs and defaults to the current chunker schema', () => {
    const first = fingerprint();
    const reordered = createEmbeddingFingerprint({
      documentPrefix: '',
      queryPrefix: '',
      normalized: true,
      dtype: 'float32',
      dimension: 3,
      revision: 'unit-revision',
      model: 'unit/model',
      provider: 'local'
    });

    expect(first.chunkerSchemaVersion).toBe(1);
    expect(embeddingFingerprintId(first)).toMatch(/^[a-f0-9]{64}$/u);
    expect(embeddingFingerprintId(first)).toBe(embeddingFingerprintId(reordered));
    expect(fingerprintsEqual(first, reordered)).toBe(true);
    expect(() => assertCompatibleFingerprint(first, reordered)).not.toThrow();
  });

  it('isolates indexes when any model contract field changes', () => {
    const indexed = fingerprint();
    const changed = fingerprint({ normalized: false });

    expect(fingerprintsEqual(indexed, changed)).toBe(false);
    expect(() => assertCompatibleFingerprint(indexed, changed)).toThrow(/fingerprint mismatch/u);
  });

  it('rejects empty names, invalid dimensions, and invalid schema versions', () => {
    expect(() => assertEmbeddingFingerprint(fingerprint({ dimension: 0 }))).toThrow(/positive integer/u);
    expect(() => assertEmbeddingFingerprint(fingerprint({ dimension: 2.5 }))).toThrow(/positive integer/u);
    expect(() => assertEmbeddingFingerprint(fingerprint({ model: ' ' }))).toThrow(/non-empty/u);
    expect(() => assertEmbeddingFingerprint(fingerprint({ revision: '' }))).toThrow(/non-empty/u);
    expect(() => assertEmbeddingFingerprint(fingerprint({ chunkerSchemaVersion: 0 }))).toThrow(/schema/u);
  });
});

describe('embedding vector validation', () => {
  it('normalizes finite non-zero vectors to unit length', () => {
    const normalized = normalizeVector([3, 4, 0]);
    expect(normalized).toEqual([0.6, 0.8, 0]);
    expect(Math.hypot(...normalized)).toBeCloseTo(1, 12);
  });

  it('rejects zero, non-finite, count-mismatched, and inconsistent vectors', () => {
    expect(() => normalizeVector([0, 0])).toThrow(/zero magnitude/u);
    expect(() => normalizeVector([1, Number.NaN])).toThrow(/non-finite/u);
    expect(() => validateEmbeddingBatch([[1, 2]], 2)).toThrow(/count mismatch/u);
    expect(() => validateEmbeddingBatch([], 0)).toThrow(/empty vector/u);
    expect(() => validateEmbeddingBatch([[1, 2], [1]], 2)).toThrow(/inconsistent/u);
    expect(() => validateEmbeddingBatch([[1, Number.POSITIVE_INFINITY]], 1)).toThrow(/non-finite/u);
    expect(validateEmbeddingBatch([[1, 2], [3, 4]], 2)).toBe(2);
  });
});

describe('retry policy', () => {
  it('retries transient statuses with Retry-After and bounded attempt count', async () => {
    const delays: number[] = [];
    const operation = vi
      .fn<(attempt: number) => Promise<string>>()
      .mockRejectedValueOnce(new HttpStatusError(429, 'limited', '2'))
      .mockRejectedValueOnce(new HttpStatusError(503, 'down'))
      .mockResolvedValue('ok');

    await expect(
      withRetry(operation, {
        attempts: 3,
        baseDelayMs: 100,
        random: () => 0.5,
        sleep: async delay => {
          delays.push(delay);
        }
      })
    ).resolves.toBe('ok');
    expect(operation).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([2_000, 100]);
  });

  it('does not retry permanent HTTP or abort errors', async () => {
    const permanent = vi.fn(async () => {
      throw new HttpStatusError(402, 'credits required');
    });
    const sleep = vi.fn(async () => undefined);

    await expect(withRetry(permanent, { attempts: 3, sleep })).rejects.toMatchObject({ status: 402 });
    expect(permanent).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(isTransientError(new HttpStatusError(429, 'limited'))).toBe(true);
    expect(isTransientError(new HttpStatusError(401, 'bad credentials'))).toBe(false);
    expect(isTransientError(new DOMException('Aborted', 'AbortError'))).toBe(false);
  });

  it('honors cancellation before invoking the operation', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled by test'));
    const operation = vi.fn(async () => 'unreachable');

    await expect(withRetry(operation, { signal: controller.signal })).rejects.toThrow('cancelled by test');
    expect(operation).not.toHaveBeenCalled();
  });

  it('parses numeric and HTTP-date Retry-After values', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    expect(retryAfterMs('1.5', now)).toBe(1_500);
    expect(retryAfterMs('Thu, 01 Jan 2026 00:00:03 GMT', now)).toBe(3_000);
    expect(retryAfterMs('invalid', now)).toBeNull();
    expect(retryAfterMs('', now)).toBeNull();
    expect(retryAfterMs('   ', now)).toBeNull();
    expect(retryAfterMs(null, now)).toBeNull();
  });

  it('removes abort listeners after normal backoff sleep completes', async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    const operation = vi
      .fn<(attempt: number) => Promise<string>>()
      .mockRejectedValueOnce(new HttpStatusError(503, 'temporary', '0.01'))
      .mockResolvedValue('recovered');

    await expect(
      withRetry(operation, { attempts: 2, signal: controller.signal })
    ).resolves.toBe('recovered');
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});

describe('OpenRouter embedding provider safety', () => {
  it('requires a :free model and rejects paid fallback at construction', () => {
    expect(
      () => new OpenRouterEmbeddingProvider(openRouterConfig({ embeddingModel: 'nvidia/nemotron-3-embed-1b' }), {
        allowSourceTransmission: true
      })
    ).toThrow(/:free suffix/u);

    const unsafe = { ...openRouterConfig(), allowPaidFallback: true } as unknown as AppConfig['openRouter'];
    expect(() => new OpenRouterEmbeddingProvider(unsafe, { allowSourceTransmission: true })).toThrow(
      /Paid OpenRouter fallback is forbidden/u
    );
  });

  it('fails closed without credentials or explicit source-transmission consent', async () => {
    const fetchMock = vi.fn(async () => Response.json({ data: [] }));
    const missing = new OpenRouterEmbeddingProvider(openRouterConfig({ apiKey: '', configured: false }), {
      allowSourceTransmission: true,
      fetch: fetchMock
    });
    const denied = new OpenRouterEmbeddingProvider(openRouterConfig(), {
      allowSourceTransmission: false,
      fetch: fetchMock
    });

    await expect(missing.embedQuery('query')).rejects.toThrow(/credentials are not configured/u);
    await expect(denied.embedDocuments(['source code'])).rejects.toThrow(/Explicit opt-in is required/u);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(missing.healthCheck()).resolves.toMatchObject({ available: false, configured: false });
    await expect(denied.healthCheck()).resolves.toMatchObject({
      available: false,
      configured: true,
      diagnostic: 'remote source transmission denied'
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('pins NVIDIA-only free routing, applies prefixes, restores response order, and normalizes vectors', async () => {
    let observedUrl: string | URL | Request | undefined;
    let observedInit: RequestInit | undefined;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      observedUrl = url;
      observedInit = init;
      return Response.json({
        data: [
          { index: 1, embedding: vector(0, 5) },
          { index: 0, embedding: vector(3, 4) }
        ]
      });
    });
    const provider = new OpenRouterEmbeddingProvider(openRouterConfig(), {
      allowSourceTransmission: true,
      fetch: fetchMock,
      batchSize: 8
    });
    const progress = vi.fn();

    const vectors = await provider.embedDocuments(['first source', 'second source'], { onProgress: progress });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(observedUrl).toBe('https://openrouter.example/api/v1/embeddings');
    expect(observedInit?.method).toBe('POST');
    const body = requestJson(observedInit) as {
      model: string;
      input: string[];
      provider: { order: string[]; allow_fallbacks: boolean; data_collection: string };
    };
    expect(body).toEqual({
      model: 'nvidia/nemotron-3-embed-1b:free',
      input: ['passage: first source', 'passage: second source'],
      provider: { order: ['NVIDIA'], allow_fallbacks: false, data_collection: 'allow' }
    });
    expect(vectors[0]?.slice(0, 2)).toEqual([0.6, 0.8]);
    expect(vectors[1]?.slice(0, 2)).toEqual([0, 1]);
    expect(progress).toHaveBeenCalledWith({ completed: 2, total: 2 });
    await expect(provider.fingerprint()).resolves.toMatchObject({
      provider: 'openrouter',
      dimension: 2_048,
      normalized: true,
      queryPrefix: 'query: ',
      documentPrefix: 'passage: '
    });
  });

  it('uses a query prefix and batches without sending empty requests', async () => {
    const observedInputs: string[][] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      void url;
      const body = requestJson(init) as { input: string[] };
      observedInputs.push(body.input);
      return Response.json({ data: body.input.map((_value, index) => ({ index, embedding: vector(1) })) });
    });
    const provider = new OpenRouterEmbeddingProvider(openRouterConfig(), {
      allowSourceTransmission: true,
      fetch: fetchMock,
      batchSize: 1
    });

    await expect(provider.embedQuery('restore session')).resolves.toHaveLength(2_048);
    await expect(provider.embedDocuments(['one', 'two'])).resolves.toHaveLength(2);
    await expect(provider.embedDocuments([])).resolves.toEqual([]);
    expect(observedInputs).toEqual([['query: restore session'], ['passage: one'], ['passage: two']]);
  });

  it('does not retry payment errors and never exposes credentials or provider response bodies', async () => {
    const apiKey = 'TEST_ONLY_NEVER_EXPOSE_0123456789';
    const fetchMock = vi.fn(async () => new Response('provider-private-detail', { status: 402 }));
    const provider = new OpenRouterEmbeddingProvider(openRouterConfig({ apiKey }), {
      allowSourceTransmission: true,
      fetch: fetchMock
    });
    let message = '';
    try {
      await provider.embedQuery('query');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(message).toContain('free endpoint unavailable without credits (402)');
    expect(message).not.toContain(apiKey);
    expect(message).not.toContain('provider-private-detail');
  });

  it('cancels the response body on non-OK HTTP responses to avoid connection leaks', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      }
    });
    const fetchMock = vi.fn(async () => new Response(body, { status: 403 }));
    const provider = new OpenRouterEmbeddingProvider(openRouterConfig(), {
      allowSourceTransmission: true,
      fetch: fetchMock
    });

    await expect(provider.embedQuery('safe query')).rejects.toMatchObject({ status: 403 });
    expect(cancelled).toBe(true);
  });

  it('retries rate limits at most three times and rejects malformed or wrong-dimensional responses', async () => {
    const limitedFetch = vi.fn(async () => new Response('', { status: 429, headers: { 'retry-after': '0' } }));
    const limited = new OpenRouterEmbeddingProvider(openRouterConfig(), {
      allowSourceTransmission: true,
      fetch: limitedFetch
    });
    await expect(limited.embedQuery('query')).rejects.toMatchObject({ status: 429 });
    expect(limitedFetch).toHaveBeenCalledTimes(3);

    const malformedFetch = vi.fn(async () => Response.json({ unexpected: [] }));
    const malformed = new OpenRouterEmbeddingProvider(openRouterConfig(), {
      allowSourceTransmission: true,
      fetch: malformedFetch
    });
    await expect(malformed.embedQuery('query')).rejects.toThrow(/malformed embedding response/u);
    expect(malformedFetch).toHaveBeenCalledTimes(1);

    const shortFetch = vi.fn(async () => Response.json({ data: [{ index: 0, embedding: [3, 4] }] }));
    const short = new OpenRouterEmbeddingProvider(openRouterConfig(), {
      allowSourceTransmission: true,
      fetch: shortFetch
    });
    await expect(short.embedQuery('query')).rejects.toThrow(/Unexpected OpenRouter embedding dimension 2/u);
    expect(shortFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects oversized inputs before making a request', async () => {
    const fetchMock = vi.fn(async () => Response.json({ data: [] }));
    const provider = new OpenRouterEmbeddingProvider(openRouterConfig(), {
      allowSourceTransmission: true,
      fetch: fetchMock
    });

    await expect(provider.embedDocuments(['x'.repeat(120_001)])).rejects.toThrow(/safe request size/u);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects oversized provider responses before parsing their bodies', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', {
      headers: { 'content-length': String(9 * 1024 * 1024) }
    }));
    const provider = new OpenRouterEmbeddingProvider(openRouterConfig(), {
      allowSourceTransmission: true,
      fetch: fetchMock
    });

    await expect(provider.embedQuery('safe query')).rejects.toThrow(/response exceeds.*safety limit/iu);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shares a two-request concurrency ceiling across provider instances', async () => {
    let active = 0;
    let maximumActive = 0;
    const fetchMock = vi.fn(async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise(resolvePromise => setTimeout(resolvePromise, 20));
      active -= 1;
      return Response.json({ data: [{ index: 0, embedding: vector(1) }] });
    });
    const providers = Array.from({ length: 5 }, () => new OpenRouterEmbeddingProvider(openRouterConfig(), {
      allowSourceTransmission: true,
      fetch: fetchMock
    }));

    await Promise.all(providers.map(async (provider, index) => provider.embedQuery(`safe query ${String(index)}`)));

    expect(maximumActive).toBeLessThanOrEqual(2);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});
