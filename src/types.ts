export type EmbeddingProviderName = 'local' | 'openrouter';
export type RerankMode = 'auto' | 'off' | 'on';
export type IndexPhase =
  | 'idle'
  | 'scanning'
  | 'chunking'
  | 'embedding'
  | 'writing'
  | 'activating'
  | 'failed';

export interface CodebaseIdentity {
  id: string;
  name: string;
  root: string;
  rootKey: string;
}

export interface ScannedFile {
  absolutePath: string;
  relativePath: string;
  pathKey: string;
  language: string;
  content: string;
  fileHash: string;
  size: number;
  modifiedAtMs: number;
  isTest: boolean;
}

export interface CodeChunk {
  id: string;
  codebaseId: string;
  relativePath: string;
  pathKey: string;
  fileHash: string;
  contentHash: string;
  language: string;
  symbol: string;
  qualifiedSymbol: string;
  parentSymbol: string;
  chunkType: string;
  startLine: number;
  endLine: number;
  signature: string;
  comments: string;
  content: string;
  snippet: string;
  searchText: string;
  isTest: boolean;
  parserVersion: string;
  chunkerSchemaVersion: number;
  ordinal: number;
  segmentIndex: number;
}

export interface FileManifestEntry {
  relativePath: string;
  pathKey: string;
  fileHash: string;
  size: number;
  modifiedAtMs: number;
  chunkIds: string[];
}

export interface EmbeddingFingerprint {
  provider: EmbeddingProviderName;
  model: string;
  revision: string;
  dimension: number;
  dtype: string;
  normalized: boolean;
  queryPrefix: string;
  documentPrefix: string;
  chunkerSchemaVersion: number;
}

export interface VectorIndexManifest {
  fingerprintId: string;
  fingerprint: EmbeddingFingerprint;
  tableName: string;
  chunkCount: number;
  builtAt: string;
}

export interface GitIndexManifest {
  enabled: boolean;
  commitCount: number;
  lastCommit: string;
  tableName: string;
  cursor?: {
    schemaVersion: 1;
    lastCommit: string;
    collectedAt: string;
    scopeId?: string;
  };
}

export interface IndexManifest {
  schemaVersion: number;
  generation: string;
  createdAt: string;
  activatedAt: string;
  codebase: CodebaseIdentity;
  chunkerFingerprint: string;
  lexicalTable: string;
  files: Record<string, FileManifestEntry>;
  vectors: Record<string, VectorIndexManifest>;
  git: GitIndexManifest;
  fileCount: number;
  chunkCount: number;
  lastIndexedAt: string;
  scanPolicy?: {
    include: string[];
    exclude: string[];
  };
}

export interface RegistryEntry {
  codebase: CodebaseIdentity;
  activeGeneration: string;
  manifestPath: string;
  updatedAt: string;
}

export interface RegistryFile {
  schemaVersion: number;
  codebases: Record<string, RegistryEntry>;
}

export interface IndexProgress {
  codebase: string;
  phase: IndexPhase;
  completed: number;
  total: number;
  message: string;
  startedAt: string;
  updatedAt: string;
  lastFailure: string;
}

export interface RetrievalScores {
  lexicalScore: number | null;
  lexicalRank: number | null;
  vectorScore: number | null;
  vectorRank: number | null;
  symbolScore: number | null;
  fusedScore: number;
  rerankerScore: number | null;
}

export interface SearchResult extends RetrievalScores {
  chunkId: string;
  codebase: string;
  relativePath: string;
  startLine: number;
  endLine: number;
  symbol: string;
  chunkType: string;
  language: string;
  snippet: string;
  embeddingFingerprint: string;
  indexFreshness: string;
  degraded: boolean;
  symbolMatchKind: 'definition' | 'reference' | null;
}

export interface GitHistoryRecord {
  id: string;
  codebaseId: string;
  sha: string;
  parentSha: string;
  committedAt: string;
  authorName: string;
  authorEmail: string;
  subject: string;
  body: string;
  changedPaths: string;
  changeTypes: string;
  excerpt: string;
  commitType: string;
  insertions: number;
  deletions: number;
  searchText: string;
}
