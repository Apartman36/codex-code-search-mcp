import type { EmbeddingFingerprint } from '../types.js';
import { canonicalJson } from '../utils/canonical-json.js';
import { sha256 } from '../utils/hash.js';

export function embeddingFingerprintId(fingerprint: EmbeddingFingerprint): string {
  assertValidEmbeddingFingerprint(fingerprint);
  return sha256(canonicalJson(fingerprint));
}

export function embeddingFingerprintsEqual(
  left: EmbeddingFingerprint,
  right: EmbeddingFingerprint
): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

export function assertValidEmbeddingFingerprint(fingerprint: EmbeddingFingerprint): void {
  if (fingerprint === null || typeof fingerprint !== 'object') {
    throw new Error('Embedding fingerprint must be an object.');
  }
  if (fingerprint.provider !== 'local' && fingerprint.provider !== 'openrouter') {
    throw new Error('Embedding fingerprint provider is invalid.');
  }
  if (!Number.isSafeInteger(fingerprint.dimension) || fingerprint.dimension <= 0) {
    throw new Error('Embedding fingerprint dimension must be a positive safe integer.');
  }
  if (!Number.isSafeInteger(fingerprint.chunkerSchemaVersion) || fingerprint.chunkerSchemaVersion <= 0) {
    throw new Error('Embedding fingerprint chunker schema version must be a positive safe integer.');
  }
  for (const key of ['model', 'revision', 'dtype'] as const) {
    if (typeof fingerprint[key] !== 'string' || fingerprint[key].trim().length === 0) {
      throw new Error(`Embedding fingerprint field ${key} must not be empty.`);
    }
  }
  if (
    typeof fingerprint.normalized !== 'boolean' ||
    typeof fingerprint.queryPrefix !== 'string' ||
    typeof fingerprint.documentPrefix !== 'string'
  ) {
    throw new Error('Embedding fingerprint normalization and prefix fields are invalid.');
  }
}
