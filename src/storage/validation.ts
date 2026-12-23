import { INDEX_SCHEMA_VERSION } from '../constants.js';
import type {
  CodeChunk,
  EmbeddingFingerprint,
  GitHistoryRecord,
  IndexManifest,
  RegistryFile
} from '../types.js';
import { CodeSearchError } from '../utils/errors.js';
import {
  assertValidEmbeddingFingerprint,
  embeddingFingerprintId,
  embeddingFingerprintsEqual
} from './fingerprint.js';
import type { CurrentGenerationPointer } from './types.js';
import { assertTableName } from './paths.js';

export function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CodeSearchError('STORAGE_CORRUPT', `${label} is not a JSON object.`);
  }
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new CodeSearchError('STORAGE_CORRUPT', `${label} field ${key} is invalid.`);
  }
  return value;
}

function integerField(record: Record<string, unknown>, key: string, label: string): number {
  const value = record[key];
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new CodeSearchError('STORAGE_CORRUPT', `${label} field ${key} is invalid.`);
  }
  return value as number;
}

function nonnegativeNumberField(record: Record<string, unknown>, key: string, label: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new CodeSearchError('STORAGE_CORRUPT', `${label} field ${key} is invalid.`);
  }
  return value;
}

export function validateRegistry(value: unknown): RegistryFile {
  const record = asRecord(value, 'Registry');
  if (integerField(record, 'schemaVersion', 'Registry') !== INDEX_SCHEMA_VERSION) {
    throw new CodeSearchError('STORAGE_SCHEMA_MISMATCH', 'Registry schema version is not supported.');
  }
  const codebases = asRecord(record.codebases, 'Registry codebases');
  for (const [codebaseId, entryValue] of Object.entries(codebases)) {
    const entry = asRecord(entryValue, `Registry entry ${codebaseId}`);
    const codebase = asRecord(entry.codebase, `Registry codebase ${codebaseId}`);
    if (stringField(codebase, 'id', 'Codebase') !== codebaseId) {
      throw new CodeSearchError('STORAGE_CORRUPT', 'Registry codebase key does not match its identity.');
    }
    stringField(entry, 'activeGeneration', 'Registry entry');
    stringField(entry, 'manifestPath', 'Registry entry');
    stringField(entry, 'updatedAt', 'Registry entry');
  }
  return value as RegistryFile;
}

export function validateCurrentPointer(value: unknown, codebaseId: string): CurrentGenerationPointer {
  const record = asRecord(value, 'Current generation pointer');
  if (integerField(record, 'schemaVersion', 'Current generation pointer') !== INDEX_SCHEMA_VERSION) {
    throw new CodeSearchError('STORAGE_SCHEMA_MISMATCH', 'Current pointer schema version is not supported.');
  }
  if (stringField(record, 'codebaseId', 'Current generation pointer') !== codebaseId) {
    throw new CodeSearchError('STORAGE_CORRUPT', 'Current pointer belongs to a different codebase.');
  }
  stringField(record, 'generation', 'Current generation pointer');
  stringField(record, 'manifestPath', 'Current generation pointer');
  stringField(record, 'manifestSha256', 'Current generation pointer');
  stringField(record, 'activatedAt', 'Current generation pointer');
  return value as CurrentGenerationPointer;
}

export function validateManifest(value: unknown, codebaseId?: string): IndexManifest {
  const record = asRecord(value, 'Index manifest');
  if (integerField(record, 'schemaVersion', 'Index manifest') !== INDEX_SCHEMA_VERSION) {
    throw new CodeSearchError('STORAGE_SCHEMA_MISMATCH', 'Index manifest schema version is not supported.');
  }
  const codebase = asRecord(record.codebase, 'Manifest codebase');
  const manifestCodebaseId = stringField(codebase, 'id', 'Manifest codebase');
  stringField(codebase, 'name', 'Manifest codebase');
  stringField(codebase, 'root', 'Manifest codebase');
  stringField(codebase, 'rootKey', 'Manifest codebase');
  if (codebaseId !== undefined && manifestCodebaseId !== codebaseId) {
    throw new CodeSearchError('STORAGE_CORRUPT', 'Manifest belongs to a different codebase.');
  }
  stringField(record, 'generation', 'Index manifest');
  assertTableName(stringField(record, 'lexicalTable', 'Index manifest'));
  stringField(record, 'chunkerFingerprint', 'Index manifest');
  stringField(record, 'createdAt', 'Index manifest');
  stringField(record, 'activatedAt', 'Index manifest');
  stringField(record, 'lastIndexedAt', 'Index manifest');
  integerField(record, 'fileCount', 'Index manifest');
  integerField(record, 'chunkCount', 'Index manifest');
  if (record.scanPolicy !== undefined) {
    const scanPolicy = asRecord(record.scanPolicy, 'Manifest scan policy');
    for (const field of ['include', 'exclude'] as const) {
      if (!Array.isArray(scanPolicy[field]) || scanPolicy[field].some(value => typeof value !== 'string')) {
        throw new CodeSearchError('STORAGE_CORRUPT', `Manifest scan policy ${field} patterns are invalid.`);
      }
    }
  }
  const files = asRecord(record.files, 'Manifest files');
  for (const [fileKey, fileValue] of Object.entries(files)) {
    const file = asRecord(fileValue, `Manifest file ${fileKey}`);
    stringField(file, 'relativePath', 'Manifest file');
    if (stringField(file, 'pathKey', 'Manifest file') !== fileKey) {
      throw new CodeSearchError('STORAGE_CORRUPT', 'Manifest file key does not match its path key.');
    }
    stringField(file, 'fileHash', 'Manifest file');
    integerField(file, 'size', 'Manifest file');
    nonnegativeNumberField(file, 'modifiedAtMs', 'Manifest file');
    if (!Array.isArray(file.chunkIds) || file.chunkIds.some(id => typeof id !== 'string' || id.length === 0)) {
      throw new CodeSearchError('STORAGE_CORRUPT', 'Manifest file chunk IDs are invalid.');
    }
  }
  const vectors = asRecord(record.vectors, 'Manifest vector tables');
  for (const [fingerprintId, vectorValue] of Object.entries(vectors)) {
    const vector = asRecord(vectorValue, `Vector manifest ${fingerprintId}`);
    const fingerprint = asRecord(vector.fingerprint, `Embedding fingerprint ${fingerprintId}`) as unknown as EmbeddingFingerprint;
    try {
      assertValidEmbeddingFingerprint(fingerprint);
    } catch (error) {
      throw new CodeSearchError('STORAGE_CORRUPT', 'Vector manifest embedding fingerprint is invalid.', {
        cause: error
      });
    }
    if (embeddingFingerprintId(fingerprint) !== fingerprintId) {
      throw new CodeSearchError('FINGERPRINT_MISMATCH', 'Vector manifest fingerprint hash is invalid.');
    }
    if (stringField(vector, 'fingerprintId', 'Vector manifest') !== fingerprintId) {
      throw new CodeSearchError('FINGERPRINT_MISMATCH', 'Vector manifest fingerprint ID is inconsistent.');
    }
    assertTableName(stringField(vector, 'tableName', 'Vector manifest'));
    integerField(vector, 'chunkCount', 'Vector manifest');
    stringField(vector, 'builtAt', 'Vector manifest');
  }
  const git = asRecord(record.git, 'Manifest Git index');
  if (typeof git.enabled !== 'boolean') {
    throw new CodeSearchError('STORAGE_CORRUPT', 'Manifest Git enabled flag is invalid.');
  }
  integerField(git, 'commitCount', 'Manifest Git index');
  if (typeof git.lastCommit !== 'string') {
    throw new CodeSearchError('STORAGE_CORRUPT', 'Manifest Git last commit field is invalid.');
  }
  assertTableName(stringField(git, 'tableName', 'Manifest Git index'));
  if (git.cursor !== undefined) {
    const cursor = asRecord(git.cursor, 'Manifest Git cursor');
    if (integerField(cursor, 'schemaVersion', 'Manifest Git cursor') !== 1) {
      throw new CodeSearchError('STORAGE_CORRUPT', 'Manifest Git cursor schema version is invalid.');
    }
    if (typeof cursor.lastCommit !== 'string') {
      throw new CodeSearchError('STORAGE_CORRUPT', 'Manifest Git cursor lastCommit is invalid.');
    }
    stringField(cursor, 'collectedAt', 'Manifest Git cursor');
    if (cursor.scopeId !== undefined && typeof cursor.scopeId !== 'string') {
      throw new CodeSearchError('STORAGE_CORRUPT', 'Manifest Git cursor scopeId is invalid.');
    }
  }
  return value as IndexManifest;
}

export function assertChunk(chunk: CodeChunk, codebaseId: string): void {
  if (chunk.codebaseId !== codebaseId) {
    throw new CodeSearchError('CHUNK_CODEBASE_MISMATCH', 'Chunk belongs to a different codebase.');
  }
  if (chunk.id.length === 0 || chunk.pathKey.length === 0 || chunk.searchText.length === 0) {
    throw new CodeSearchError('INVALID_CHUNK', 'Chunk identity, path, and search text must not be empty.');
  }
  for (const value of [chunk.startLine, chunk.endLine, chunk.ordinal, chunk.segmentIndex]) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
      throw new CodeSearchError('INVALID_CHUNK', 'Chunk numeric metadata is outside the supported range.');
    }
  }
}

export function assertGitRecord(record: GitHistoryRecord, codebaseId: string): void {
  if (record.codebaseId !== codebaseId || record.id.length === 0 || record.sha.length === 0) {
    throw new CodeSearchError('INVALID_GIT_RECORD', 'Git record identity does not match the staged codebase.');
  }
  for (const value of [record.insertions, record.deletions]) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
      throw new CodeSearchError('INVALID_GIT_RECORD', 'Git record line counts are outside the supported range.');
    }
  }
}

export function assertFingerprintCompatibility(
  expectedId: string,
  expected: EmbeddingFingerprint,
  actual: EmbeddingFingerprint
): void {
  if (embeddingFingerprintId(actual) !== expectedId || !embeddingFingerprintsEqual(expected, actual)) {
    throw new CodeSearchError(
      'FINGERPRINT_MISMATCH',
      'The requested embedding fingerprint is incompatible with this vector table.'
    );
  }
}
