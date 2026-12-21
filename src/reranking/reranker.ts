import type { RerankMode } from '../types.js';
import type { FusedChunk } from '../search/ranking.js';

export interface RerankRequest {
  query: string;
  candidates: readonly FusedChunk[];
  mode: RerankMode;
  signal?: AbortSignal;
}

export interface RerankOutcome {
  scores: ReadonlyMap<string, number>;
  applied: boolean;
  diagnostic: string;
  latencyMs: number | null;
}

export interface Reranker {
  rerank(request: RerankRequest): Promise<RerankOutcome>;
}

export function skippedRerank(diagnostic: string): RerankOutcome {
  return { scores: new Map(), applied: false, diagnostic, latencyMs: null };
}
