import type {
  CodeChunk,
  CodebaseIdentity,
  EmbeddingFingerprint,
  GitHistoryRecord,
  IndexManifest,
  RegistryFile
} from '../types.js';

export interface VectorRecord {
  chunk: CodeChunk;
  vector: readonly number[];
}

export interface VectorSetInput {
  fingerprint: EmbeddingFingerprint;
  fingerprintId?: string;
  tableName?: string;
  records?: readonly VectorRecord[];
}

export interface GitStageInput {
  enabled: boolean;
  tableName?: string;
  records?: readonly GitHistoryRecord[];
}

export interface CreateGenerationInput {
  codebase: CodebaseIdentity;
  generation?: string;
  lexicalTable?: string;
  chunks?: readonly CodeChunk[];
  vectors?: readonly VectorSetInput[];
  git?: GitStageInput;
}

export interface StagedVectorTable {
  fingerprintId: string;
  fingerprint: EmbeddingFingerprint;
  tableName: string;
}

/**
 * An opaque-ish handle to a mutable generation. Consumers should persist the
 * returned manifest, not this handle. The token prevents accidental use of a
 * reconstructed path supplied by untrusted input.
 */
export interface StagedGeneration {
  codebase: CodebaseIdentity;
  generation: string;
  lexicalTable: string;
  vectorTables: Record<string, StagedVectorTable>;
  gitTable: string;
  gitEnabled: boolean;
  readonly stageToken: string;
}

export interface StorageFilter {
  includeTests?: boolean;
  languages?: readonly string[];
  pathPrefix?: string;
}

export interface StorageSearchOptions extends StorageFilter {
  limit?: number;
}

export interface LexicalSearchHit {
  chunk: CodeChunk;
  score: number;
}

export interface VectorSearchHit {
  chunk: CodeChunk;
  distance: number;
  score: number;
  fingerprintId: string;
}

export interface GitSearchHit {
  record: GitHistoryRecord;
  score: number;
}

export interface VectorTableStatus {
  fingerprintId: string;
  tableName: string;
  rowCount: number;
  indexedRows: number;
  unindexedRows: number;
  indexType: string;
}

export interface StorageStatus {
  codebaseId: string;
  activeGeneration: string;
  manifest: IndexManifest | null;
  lexicalRows: number;
  lexicalIndexReady: boolean;
  vectorTables: VectorTableStatus[];
  gitRows: number;
  staleGenerations: number;
  lastFailure: string;
  stagingGenerations: number;
}

export interface CleanupResult {
  removedGenerations: string[];
  removedStagingDirectories: string[];
  retainedGenerations: string[];
}

export interface StorageOptions {
  dataDir: string;
  keepGenerations?: number;
  lockStaleMs?: number;
  batchSize?: number;
  createVectorIndexAtRows?: number;
}

export interface CurrentGenerationPointer {
  schemaVersion: number;
  codebaseId: string;
  generation: string;
  manifestPath: string;
  manifestSha256: string;
  activatedAt: string;
}

export interface RegistrySnapshot {
  registry: RegistryFile;
  recoveredEntries: number;
}
