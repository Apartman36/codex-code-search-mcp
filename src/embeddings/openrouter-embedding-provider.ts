import type { AppConfig } from '../config/config.js';
import { detectHighConfidenceSecretKinds } from '../security/redaction.js';
import { normalizeSecureProviderBaseUrl } from '../security/provider-url.js';
import type { EmbeddingFingerprint } from '../types.js';
import { createEmbeddingFingerprint } from './embedding-fingerprint.js';
import {
  normalizeVector,
  validateEmbeddingBatch,
  type EmbeddingProvider,
  type EmbeddingProviderHealth,
  type EmbeddingRequestOptions
} from './embedding-provider.js';
import { HttpStatusError, withRetry } from './retry.js';
import { readBoundedJsonResponse } from './bounded-json-response.js';
import { runRemoteProviderTask } from '../utils/concurrency.js';

const EXPECTED_DIMENSION = 2048;
const MAX_INPUT_CHARS = 120_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

interface OpenRouterEmbeddingOptions {
  allowSourceTransmission: boolean;
  fetch?: typeof globalThis.fetch;
  batchSize?: number;
  timeoutMs?: number;
}

interface OpenRouterEmbeddingDatum {
  index: number;
  embedding: number[];
}

function safeErrorMessage(status: number): string {
  const descriptions: Record<number, string> = {
    400: 'request rejected',
    401: 'credentials rejected',
    402: 'free endpoint unavailable without credits',
    403: 'request forbidden by key permissions or guardrails',
    404: 'free model or endpoint not found',
    408: 'request timed out',
    429: 'free endpoint rate limited',
    500: 'provider internal error',
    502: 'provider gateway error',
    503: 'provider unavailable',
    529: 'provider overloaded'
  };
  return descriptions[status] ?? 'unexpected provider response';
}

function parseResponse(value: unknown): OpenRouterEmbeddingDatum[] {
  if (value === null || typeof value !== 'object' || !('data' in value) || !Array.isArray(value.data)) {
    throw new Error('OpenRouter returned a malformed embedding response.');
  }
  return value.data.map((entry: unknown, responseIndex: number) => {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      !('embedding' in entry) ||
      !Array.isArray(entry.embedding) ||
      !entry.embedding.every((item: unknown) => typeof item === 'number')
    ) {
      throw new Error('OpenRouter returned a malformed embedding vector.');
    }
    const index = 'index' in entry && typeof entry.index === 'number' ? entry.index : responseIndex;
    return { index, embedding: entry.embedding };
  });
}

export class OpenRouterEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'openrouter' as const;
  readonly model: string;
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #allowSourceTransmission: boolean;
  readonly #fetch: typeof globalThis.fetch;
  readonly #batchSize: number;
  readonly #timeoutMs: number;
  #dimension: number | null = null;

  constructor(config: AppConfig['openRouter'], options: OpenRouterEmbeddingOptions) {
    if (config.allowPaidFallback) throw new Error('Paid OpenRouter fallback is forbidden.');
    if (!config.embeddingModel.endsWith(':free')) {
      throw new Error('OpenRouter embedding model must retain the :free suffix.');
    }
    this.model = config.embeddingModel;
    this.#apiKey = config.apiKey;
    this.#baseUrl = normalizeSecureProviderBaseUrl(config.baseUrl);
    this.#allowSourceTransmission = options.allowSourceTransmission;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#batchSize = options.batchSize ?? 16;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
  }

  async embedDocuments(texts: readonly string[], options: EmbeddingRequestOptions = {}): Promise<number[][]> {
    return this.#embed(texts.map(text => `passage: ${text}`), options);
  }

  async embedQuery(text: string, options: EmbeddingRequestOptions = {}): Promise<number[]> {
    const vectors = await this.#embed([`query: ${text}`], options);
    const vector = vectors[0];
    if (vector === undefined) throw new Error('OpenRouter returned no query vector.');
    return vector;
  }

  async fingerprint(): Promise<EmbeddingFingerprint> {
    return createEmbeddingFingerprint({
      provider: 'openrouter',
      model: this.model,
      revision:
        this.model === 'nvidia/nemotron-3-embed-1b:free' || this.model.includes('20260716')
          ? '20260716'
          : 'unverified-live-slug',
      dimension: this.#dimension ?? EXPECTED_DIMENSION,
      dtype: 'float32',
      normalized: true,
      queryPrefix: 'query: ',
      documentPrefix: 'passage: '
    });
  }

  async healthCheck(options: { signal?: AbortSignal } = {}): Promise<EmbeddingProviderHealth> {
    if (this.#apiKey.length === 0) return this.#health(false, false, null, 'credentials not configured');
    if (!this.#allowSourceTransmission) return this.#health(false, true, null, 'remote source transmission denied');
    const started = performance.now();
    try {
      await this.embedQuery(
        'synthetic health check',
        options.signal === undefined ? {} : { signal: options.signal }
      );
      return this.#health(true, true, performance.now() - started, 'free NVIDIA endpoint available');
    } catch (error) {
      const diagnostic = error instanceof Error ? error.message : 'provider health check failed';
      return this.#health(false, true, performance.now() - started, diagnostic);
    }
  }

  #health(available: boolean, configured: boolean, latencyMs: number | null, diagnostic: string): EmbeddingProviderHealth {
    return {
      available,
      configured,
      provider: this.name,
      model: this.model,
      dimension: this.#dimension ?? EXPECTED_DIMENSION,
      latencyMs,
      diagnostic
    };
  }

  async #embed(inputs: readonly string[], options: EmbeddingRequestOptions): Promise<number[][]> {
    if (inputs.length === 0) return [];
    if (this.#apiKey.length === 0) throw new Error('OpenRouter credentials are not configured.');
    if (!this.#allowSourceTransmission) {
      throw new Error('Remote source transmission is denied. Explicit opt-in is required before using OpenRouter.');
    }
    for (const input of inputs) {
      if (input.length > MAX_INPUT_CHARS) throw new Error('Embedding input exceeds the configured safe request size.');
      if (detectHighConfidenceSecretKinds(input).length > 0) {
        throw new Error('Remote embedding refused input containing a probable secret; use the local provider.');
      }
    }
    const output: number[][] = [];
    for (let offset = 0; offset < inputs.length; offset += this.#batchSize) {
      options.signal?.throwIfAborted();
      const batch = inputs.slice(offset, offset + this.#batchSize);
      const vectors = await this.#request(batch, options.signal);
      output.push(...vectors);
      options.onProgress?.({ completed: output.length, total: inputs.length });
    }
    return output;
  }

  async #request(inputs: readonly string[], signal?: AbortSignal): Promise<number[][]> {
    return runRemoteProviderTask(signal, async () => withRetry(
      async () => {
        const timeout = AbortSignal.timeout(this.#timeoutMs);
        const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
        const response = await this.#fetch(`${this.#baseUrl}/embeddings`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.#apiKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://github.com/Apartman36/codex-code-search-mcp',
            'X-Title': 'codex-code-search-mcp'
          },
          body: JSON.stringify({
            model: this.model,
            input: inputs,
            provider: {
              order: ['NVIDIA'],
              allow_fallbacks: false,
              data_collection: 'allow'
            }
          }),
          redirect: 'error',
          signal: requestSignal
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new HttpStatusError(
            response.status,
            `OpenRouter ${safeErrorMessage(response.status)} (${response.status}).`,
            response.headers.get('retry-after')
          );
        }
        const parsed = parseResponse(await readBoundedJsonResponse(response, MAX_RESPONSE_BYTES));
        const indexes = new Set<number>();
        for (const item of parsed) {
          if (!Number.isSafeInteger(item.index) || item.index < 0 || item.index >= inputs.length || indexes.has(item.index)) {
            throw new Error('OpenRouter returned duplicate or out-of-range embedding indexes.');
          }
          indexes.add(item.index);
        }
        parsed.sort((left, right) => left.index - right.index);
        if (parsed.some((item, index) => item.index !== index)) {
          throw new Error('OpenRouter returned an incomplete embedding index sequence.');
        }
        const normalized = parsed.map(item => normalizeVector(item.embedding));
        const dimension = validateEmbeddingBatch(normalized, inputs.length);
        if (dimension !== EXPECTED_DIMENSION) {
          throw new Error(`Unexpected OpenRouter embedding dimension ${dimension}; expected ${EXPECTED_DIMENSION}.`);
        }
        if (this.#dimension !== null && this.#dimension !== dimension) {
          throw new Error('OpenRouter embedding dimension changed within this process.');
        }
        this.#dimension = dimension;
        return normalized;
      },
      signal === undefined ? { attempts: 3 } : { attempts: 3, signal }
    ));
  }
}
