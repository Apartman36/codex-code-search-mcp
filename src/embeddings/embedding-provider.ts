import type { EmbeddingFingerprint, EmbeddingProviderName } from '../types.js';

export interface EmbeddingProgress {
  completed: number;
  total: number;
}

export interface EmbeddingRequestOptions {
  signal?: AbortSignal;
  onProgress?: (progress: EmbeddingProgress) => void;
}

export interface EmbeddingProviderHealth {
  available: boolean;
  configured: boolean;
  provider: EmbeddingProviderName;
  model: string;
  dimension: number;
  latencyMs: number | null;
  diagnostic: string;
}

export interface EmbeddingProvider {
  readonly name: EmbeddingProviderName;
  readonly model: string;
  embedDocuments(texts: readonly string[], options?: EmbeddingRequestOptions): Promise<number[][]>;
  embedQuery(text: string, options?: EmbeddingRequestOptions): Promise<number[]>;
  fingerprint(): Promise<EmbeddingFingerprint>;
  healthCheck(options?: { signal?: AbortSignal }): Promise<EmbeddingProviderHealth>;
}

export function normalizeVector(vector: readonly number[]): number[] {
  let magnitudeSquared = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) throw new Error('Embedding contained a non-finite number.');
    magnitudeSquared += value * value;
  }
  if (magnitudeSquared === 0) throw new Error('Embedding vector had zero magnitude.');
  const magnitude = Math.sqrt(magnitudeSquared);
  return vector.map(value => value / magnitude);
}

export function validateEmbeddingBatch(vectors: readonly (readonly number[])[], expectedCount: number): number {
  if (vectors.length !== expectedCount) {
    throw new Error(`Embedding response count mismatch: expected ${expectedCount}, received ${vectors.length}.`);
  }
  const dimension = vectors[0]?.length ?? 0;
  if (dimension <= 0) throw new Error('Embedding response contained an empty vector.');
  for (const vector of vectors) {
    if (vector.length !== dimension) throw new Error('Embedding response contained inconsistent vector dimensions.');
    for (const value of vector) {
      if (!Number.isFinite(value)) throw new Error('Embedding response contained a non-finite number.');
    }
  }
  return dimension;
}
