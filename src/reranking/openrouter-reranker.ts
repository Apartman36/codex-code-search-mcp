import type { AppConfig } from '../config/config.js';
import { HttpStatusError, withRetry } from '../embeddings/retry.js';
import { detectHighConfidenceSecretKinds } from '../security/redaction.js';
import { normalizeSecureProviderBaseUrl } from '../security/provider-url.js';
import { rethrowIfCancelled } from '../utils/errors.js';
import { runRemoteProviderTask } from '../utils/concurrency.js';
import { readBoundedJsonResponse } from '../embeddings/bounded-json-response.js';
import type { RerankOutcome, RerankRequest, Reranker } from './reranker.js';
import { skippedRerank } from './reranker.js';

interface OpenRouterRerankerOptions {
  allowSourceTransmission: boolean;
  autoBenchmarkApproved?: boolean;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  minimumCandidates?: number;
}

interface RerankResult {
  index: number;
  relevanceScore: number;
}

const MAX_RESPONSE_BYTES = 1024 * 1024;

function parseResults(value: unknown, documentCount: number): RerankResult[] {
  if (value === null || typeof value !== 'object' || !('results' in value) || !Array.isArray(value.results)) {
    throw new Error('OpenRouter returned a malformed rerank response.');
  }
  if (value.results.length !== documentCount) {
    throw new Error('OpenRouter returned an incomplete rerank response.');
  }
  const seen = new Set<number>();
  return value.results.map((entry: unknown) => {
    if (entry === null || typeof entry !== 'object' || !('index' in entry) || typeof entry.index !== 'number') {
      throw new Error('OpenRouter returned a malformed rerank result.');
    }
    if (!Number.isSafeInteger(entry.index) || entry.index < 0 || entry.index >= documentCount || seen.has(entry.index)) {
      throw new Error('OpenRouter returned an invalid or duplicate rerank index.');
    }
    seen.add(entry.index);
    const relevanceScore =
      'relevance_score' in entry && typeof entry.relevance_score === 'number'
        ? entry.relevance_score
        : 'score' in entry && typeof entry.score === 'number'
          ? entry.score
          : Number.NaN;
    if (!Number.isFinite(relevanceScore)) throw new Error('OpenRouter returned an invalid reranker score.');
    return { index: entry.index, relevanceScore };
  });
}

export class OpenRouterReranker implements Reranker {
  readonly #config: AppConfig['openRouter'];
  readonly #baseUrl: string;
  readonly #allowSourceTransmission: boolean;
  readonly #autoBenchmarkApproved: boolean;
  readonly #fetch: typeof globalThis.fetch;
  readonly #timeoutMs: number;
  readonly #minimumCandidates: number;

  constructor(config: AppConfig['openRouter'], options: OpenRouterRerankerOptions) {
    if (!config.rerankModel.endsWith(':free')) throw new Error('Reranker must retain the :free suffix.');
    if (config.allowPaidFallback) throw new Error('Paid OpenRouter fallback is forbidden.');
    this.#baseUrl = normalizeSecureProviderBaseUrl(config.baseUrl);
    this.#config = config;
    this.#allowSourceTransmission = options.allowSourceTransmission;
    this.#autoBenchmarkApproved = options.autoBenchmarkApproved ?? false;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#minimumCandidates = options.minimumCandidates ?? 4;
  }

  async rerank(request: RerankRequest): Promise<RerankOutcome> {
    if (request.mode === 'off') return skippedRerank('reranking disabled');
    if (request.mode === 'auto' && !this.#autoBenchmarkApproved) {
      return skippedRerank('auto reranking disabled because code-search improvement has not been demonstrated');
    }
    if (request.candidates.length < this.#minimumCandidates) return skippedRerank('candidate set too small');
    if (!this.#config.configured) return skippedRerank('OpenRouter credentials not configured');
    if (!this.#allowSourceTransmission) return skippedRerank('remote candidate transmission denied');
    if (
      detectHighConfidenceSecretKinds(request.query).length > 0 ||
      request.candidates.some(candidate => detectHighConfidenceSecretKinds(candidate.chunk.content).length > 0)
    ) {
      return skippedRerank('remote reranking refused probable secret-bearing input');
    }
    const documents = request.candidates.slice(0, 20).map(candidate => candidate.chunk.content.slice(0, 12_000));
    const started = performance.now();
    try {
      const results = await runRemoteProviderTask(request.signal, async () => withRetry(
        async () => {
          const timeout = AbortSignal.timeout(this.#timeoutMs);
          const signal = request.signal === undefined ? timeout : AbortSignal.any([request.signal, timeout]);
          const response = await this.#fetch(`${this.#baseUrl}/rerank`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.#config.apiKey}`,
              'Content-Type': 'application/json',
              'HTTP-Referer': 'https://github.com/Apartman36/codex-code-search-mcp',
              'X-Title': 'codex-code-search-mcp'
            },
            body: JSON.stringify({
              model: this.#config.rerankModel,
              query: request.query,
              documents,
              top_n: documents.length,
              provider: { order: ['NVIDIA'], allow_fallbacks: false, data_collection: 'allow' }
            }),
            redirect: 'error',
            signal
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new HttpStatusError(
              response.status,
              `OpenRouter reranker unavailable (${response.status}).`,
              response.headers.get('retry-after')
            );
          }
          return parseResults(await readBoundedJsonResponse(response, MAX_RESPONSE_BYTES), documents.length);
        },
        request.signal === undefined ? { attempts: 3 } : { attempts: 3, signal: request.signal }
      ));
      const scores = new Map<string, number>();
      for (const result of results) {
        const candidate = request.candidates[result.index];
        if (candidate !== undefined) scores.set(candidate.chunk.id, result.relevanceScore);
      }
      return {
        scores,
        applied: scores.size > 0,
        diagnostic: scores.size > 0 ? 'free NVIDIA reranker applied' : 'reranker returned no usable scores',
        latencyMs: performance.now() - started
      };
    } catch (error) {
      rethrowIfCancelled(error, request.signal);
      return {
        scores: new Map(),
        applied: false,
        diagnostic: error instanceof Error ? error.message : 'reranker unavailable',
        latencyMs: performance.now() - started
      };
    }
  }
}
