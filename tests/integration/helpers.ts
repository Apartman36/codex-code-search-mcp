import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AppConfig } from '../../src/config/config.js';
import { INDEX_SCHEMA_VERSION } from '../../src/constants.js';
import type { Logger } from '../../src/logging/logger.js';
import { embeddingFingerprintId, type StagedGeneration } from '../../src/storage/index.js';
import type {
  CodeChunk,
  CodebaseIdentity,
  EmbeddingFingerprint,
  IndexManifest
} from '../../src/types.js';
import { sha256 } from '../../src/utils/hash.js';

export const silentLogger: Logger = {
  debug: () => undefined,
  error: () => undefined,
  info: () => undefined,
  warn: () => undefined
};

export async function makeTemporaryDirectory(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function removeTemporaryDirectory(path: string): Promise<void> {
  await rm(resolve(path), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

export async function makeCodebase(root: string, id = 'integration-codebase'): Promise<CodebaseIdentity> {
  await mkdir(root, { recursive: true });
  return {
    id,
    name: id,
    root: resolve(root),
    rootKey: resolve(root).replaceAll('\\', '/').toLocaleLowerCase('en-US')
  };
}

export function makeChunk(
  codebaseId: string,
  id: string,
  options: Partial<CodeChunk> = {}
): CodeChunk {
  const relativePath = options.relativePath ?? `src/${id}.ts`;
  const content = options.content ?? `export function ${id}(): string { return '${id}'; }`;
  return {
    id,
    codebaseId,
    relativePath,
    pathKey: options.pathKey ?? relativePath.replaceAll('\\', '/').toLocaleLowerCase('en-US'),
    fileHash: options.fileHash ?? sha256(content),
    contentHash: options.contentHash ?? sha256(content),
    language: options.language ?? 'typescript',
    symbol: options.symbol ?? id,
    qualifiedSymbol: options.qualifiedSymbol ?? options.symbol ?? id,
    parentSymbol: options.parentSymbol ?? '',
    chunkType: options.chunkType ?? 'function',
    startLine: options.startLine ?? 1,
    endLine: options.endLine ?? 1,
    signature: options.signature ?? `function ${options.symbol ?? id}()`,
    comments: options.comments ?? '',
    content,
    snippet: options.snippet ?? content,
    searchText: options.searchText ?? `${relativePath}\n${options.symbol ?? id}\n${content}`,
    isTest: options.isTest ?? false,
    parserVersion: options.parserVersion ?? 'integration-parser-v1',
    chunkerSchemaVersion: options.chunkerSchemaVersion ?? 1,
    ordinal: options.ordinal ?? 0,
    segmentIndex: options.segmentIndex ?? 0
  };
}

export function makeFingerprint(model = 'integration-model-a'): EmbeddingFingerprint {
  return {
    provider: 'local',
    model,
    revision: 'integration-revision',
    dimension: 2,
    dtype: 'float32',
    normalized: true,
    queryPrefix: '',
    documentPrefix: '',
    chunkerSchemaVersion: 1
  };
}

export function makeManifest(
  stage: StagedGeneration,
  chunks: readonly CodeChunk[],
  fingerprints: readonly EmbeddingFingerprint[] = []
): IndexManifest {
  const now = new Date().toISOString();
  const grouped = new Map<string, CodeChunk[]>();
  for (const chunk of chunks) {
    const existing = grouped.get(chunk.pathKey) ?? [];
    existing.push(chunk);
    grouped.set(chunk.pathKey, existing);
  }
  const files = Object.fromEntries(
    [...grouped.entries()].map(([key, values]) => {
      const first = values[0];
      if (first === undefined) throw new Error('Integration manifest received an empty file group.');
      return [
        key,
        {
          relativePath: first.relativePath,
          pathKey: key,
          fileHash: first.fileHash,
          size: Buffer.byteLength(values.map(value => value.content).join('\n')),
          modifiedAtMs: 1,
          chunkIds: values.map(value => value.id)
        }
      ];
    })
  );
  const vectors = Object.fromEntries(
    fingerprints.map(fingerprint => {
      const fingerprintId = embeddingFingerprintId(fingerprint);
      const table = stage.vectorTables[fingerprintId];
      if (table === undefined) throw new Error('Integration vector table was not staged.');
      return [
        fingerprintId,
        {
          fingerprintId,
          fingerprint,
          tableName: table.tableName,
          chunkCount: chunks.length,
          builtAt: now
        }
      ];
    })
  );
  return {
    schemaVersion: INDEX_SCHEMA_VERSION,
    generation: stage.generation,
    createdAt: now,
    activatedAt: now,
    codebase: stage.codebase,
    chunkerFingerprint: 'integration-chunker-v1',
    lexicalTable: stage.lexicalTable,
    files,
    vectors,
    git: {
      enabled: stage.gitEnabled,
      commitCount: 0,
      lastCommit: '',
      tableName: stage.gitTable
    },
    fileCount: Object.keys(files).length,
    chunkCount: chunks.length,
    lastIndexedAt: now
  };
}

export function makeAppConfig(dataDir: string, modelCacheDir: string): AppConfig {
  return {
    dataDir,
    modelCacheDir,
    maxFileBytes: 1_048_576,
    maxFiles: 50_000,
    maxTotalSourceBytes: 134_217_728,
    maxChunks: 20_000,
    maxResponseChars: 80_000,
    defaultResultLimit: 8,
    logLevel: 'error',
    openRouter: {
      apiKey: '',
      configured: false,
      baseUrl: 'https://openrouter.ai/api/v1',
      embeddingModel: 'nvidia/nemotron-3-embed-1b:free',
      allowPaidFallback: false,
      rerankMode: 'off',
      rerankModel: 'nvidia/llama-nemotron-rerank-vl-1b-v2:free',
      sourceTransmissionDefault: 'deny'
    },
    localModel: {
      model: 'Xenova/all-MiniLM-L6-v2',
      revision: '751bff37182d3f1213fa05d7196b954e230abad9',
      dtype: 'q8'
    },
    gitHistoryRemoteEmbedding: false,
    watcherEnabled: false
  };
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8_000,
  intervalMs = 25
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(`Condition was not met within ${String(timeoutMs)} ms.`);
    await new Promise(resolvePromise => setTimeout(resolvePromise, intervalMs));
  }
}
