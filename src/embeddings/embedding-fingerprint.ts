import { CHUNKER_SCHEMA_VERSION } from '../constants.js';
import type { EmbeddingFingerprint } from '../types.js';
import { canonicalJson } from '../utils/canonical-json.js';
import { sha256 } from '../utils/hash.js';

export function embeddingFingerprintId(fingerprint: EmbeddingFingerprint): string {
  assertEmbeddingFingerprint(fingerprint);
  return sha256(canonicalJson(fingerprint));
}

export function createEmbeddingFingerprint(
  fingerprint: Omit<EmbeddingFingerprint, 'chunkerSchemaVersion'> & { chunkerSchemaVersion?: number }
): EmbeddingFingerprint {
  const value: EmbeddingFingerprint = {
    ...fingerprint,
    chunkerSchemaVersion: fingerprint.chunkerSchemaVersion ?? CHUNKER_SCHEMA_VERSION
  };
  assertEmbeddingFingerprint(value);
  return value;
}

export function assertEmbeddingFingerprint(value: EmbeddingFingerprint): void {
  if (value.dimension <= 0 || !Number.isInteger(value.dimension)) {
    throw new Error('Embedding fingerprint dimension must be a positive integer.');
  }
  if (value.model.trim() === '' || value.revision.trim() === '') {
    throw new Error('Embedding fingerprint model and revision must be non-empty.');
  }
  if (value.chunkerSchemaVersion <= 0) throw new Error('Embedding fingerprint has an invalid chunker schema version.');
}

export function fingerprintsEqual(left: EmbeddingFingerprint, right: EmbeddingFingerprint): boolean {
  return embeddingFingerprintId(left) === embeddingFingerprintId(right);
}

export function assertCompatibleFingerprint(
  indexed: EmbeddingFingerprint,
  query: EmbeddingFingerprint
): void {
  if (!fingerprintsEqual(indexed, query)) {
    throw new Error(
      `Embedding fingerprint mismatch: index ${embeddingFingerprintId(indexed)} cannot be queried with ${embeddingFingerprintId(query)}.`
    );
  }
}
