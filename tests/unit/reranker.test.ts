import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/config/config.js';
import { OpenRouterReranker } from '../../src/reranking/openrouter-reranker.js';
import type { FusedChunk } from '../../src/search/ranking.js';
import { makeChunk } from './helpers.js';

function config(): AppConfig['openRouter'] {
  return {
    apiKey: 'TEST_ONLY_OPENROUTER_VALUE_0123456789',
    configured: true,
    baseUrl: 'https://openrouter.example/api/v1',
    embeddingModel: 'nvidia/nemotron-3-embed-1b:free',
    allowPaidFallback: false,
    rerankMode: 'off',
    rerankModel: 'nvidia/llama-nemotron-rerank-vl-1b-v2:free',
    sourceTransmissionDefault: 'allow'
  };
}

function candidates(): FusedChunk[] {
  return Array.from({ length: 4 }, (_, index) => ({
    chunk: makeChunk({ id: `candidate-${String(index)}` }),
    lexicalScore: 1,
    lexicalRank: index + 1,
    vectorScore: null,
    vectorRank: null,
    symbolScore: null,
    fusedScore: 1 / (index + 1),
    rerankerScore: null
  }));
}

describe('OpenRouterReranker response validation', () => {
  it('rejects a duplicate or incomplete index batch without applying partial scores', async () => {
    const fetchMock = vi.fn(async () => Response.json({
      results: [
        { index: 0, relevance_score: 0.9 },
        { index: 0, relevance_score: 0.8 },
        { index: 2, relevance_score: 0.7 },
        { index: 3, relevance_score: 0.6 }
      ]
    }));
    const reranker = new OpenRouterReranker(config(), {
      allowSourceTransmission: true,
      fetch: fetchMock
    });

    const outcome = await reranker.rerank({ query: 'safe synthetic query', candidates: candidates(), mode: 'on' });

    expect(outcome.applied).toBe(false);
    expect(outcome.scores.size).toBe(0);
    expect(outcome.diagnostic).toMatch(/invalid or duplicate rerank index/iu);
  });

  it('accepts one unique safe-integer score for every requested document', async () => {
    const fetchMock = vi.fn(async () => Response.json({
      results: [0, 1, 2, 3].map(index => ({ index, relevance_score: 1 - index / 10 }))
    }));
    const reranker = new OpenRouterReranker(config(), {
      allowSourceTransmission: true,
      fetch: fetchMock
    });

    const outcome = await reranker.rerank({ query: 'safe synthetic query', candidates: candidates(), mode: 'on' });

    expect(outcome.applied).toBe(true);
    expect(outcome.scores.size).toBe(4);
  });

  it('rejects an oversized provider response without applying scores', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', {
      headers: { 'content-length': String(2 * 1024 * 1024) }
    }));
    const reranker = new OpenRouterReranker(config(), {
      allowSourceTransmission: true,
      fetch: fetchMock
    });

    const outcome = await reranker.rerank({ query: 'safe synthetic query', candidates: candidates(), mode: 'on' });

    expect(outcome.applied).toBe(false);
    expect(outcome.scores.size).toBe(0);
    expect(outcome.diagnostic).toMatch(/response exceeds.*safety limit/iu);
  });

  it('cancels the response body on non-OK HTTP responses', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      }
    });
    const fetchMock = vi.fn(async () => new Response(body, { status: 403 }));
    const reranker = new OpenRouterReranker(config(), {
      allowSourceTransmission: true,
      fetch: fetchMock
    });

    const outcome = await reranker.rerank({ query: 'safe synthetic query', candidates: candidates(), mode: 'on' });
    expect(outcome.applied).toBe(false);
    expect(cancelled).toBe(true);
  });
});
