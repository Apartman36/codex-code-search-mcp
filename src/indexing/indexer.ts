import { basename } from 'node:path';
import pLimit from 'p-limit';
import type { AppConfig } from '../config/config.js';
import { INDEX_SCHEMA_VERSION, MAX_GIT_HISTORY_RECORDS } from '../constants.js';
import { MiniLmEmbeddingProvider } from '../embeddings/minilm-embedding-provider.js';
import { OpenRouterEmbeddingProvider } from '../embeddings/openrouter-embedding-provider.js';
import type { EmbeddingProvider } from '../embeddings/embedding-provider.js';
import { collectGitHistory } from '../git/index.js';
import type { Logger } from '../logging/logger.js';
import { chunkFile, chunkerFingerprint } from '../parsing/chunker.js';
import { canonicalDirectory, codebaseId, pathKey, safeCodebaseName } from '../security/paths.js';
import { sanitizeLogText } from '../security/redaction.js';
import { scanCodebase } from '../scanning/scanner.js';
import {
  embeddingFingerprintId,
  embeddingFingerprintsEqual,
  type LanceGenerationStore,
  type StagedGeneration,
  type VectorRecord,
  type VectorSetInput
} from '../storage/index.js';
import type {
  CodeChunk,
  CodebaseIdentity,
  EmbeddingFingerprint,
  FileManifestEntry,
  GitHistoryRecord,
  IndexManifest,
  IndexPhase,
  IndexProgress
} from '../types.js';
import { rethrowIfCancelled } from '../utils/errors.js';

export interface IndexCodebaseInput {
  path: string;
  name?: string;
  embeddingProvider: 'local' | 'openrouter';
  buildLocalFallback?: boolean;
  includeGitHistory?: boolean;
  allowRemoteSourceTransmission?: boolean;
  include?: string[];
  exclude?: string[];
  signal?: AbortSignal;
}

export interface UpdateIndexInput {
  codebaseId: string;
  allowRemoteSourceTransmission?: boolean;
  signal?: AbortSignal;
}

export interface IndexOperationResult {
  manifest: IndexManifest;
  warnings: string[];
  degraded: boolean;
  scan: {
    files: number;
    chunks: number;
    added: number;
    modified: number;
    deleted: number;
    unchanged: number;
  };
  providers: string[];
  timingsMs: Record<string, number>;
}

export interface ClearIndexResult {
  codebaseId: string;
  deletedAll: boolean;
  removedFingerprint: string;
  activeManifest: IndexManifest | null;
}

interface BuiltVectorSet {
  fingerprint: EmbeddingFingerprint;
  records: VectorRecord[];
}

interface ChangedFiles {
  added: string[];
  modified: string[];
  deleted: string[];
  unchanged: string[];
}

function mergeGitRecords(
  existing: readonly GitHistoryRecord[],
  incoming: readonly GitHistoryRecord[]
): GitHistoryRecord[] {
  const records = new Map(existing.map(record => [record.id, record]));
  for (const record of incoming) records.set(record.id, record);
  return [...records.values()].sort(
    (left, right) => right.committedAt.localeCompare(left.committedAt) || right.sha.localeCompare(left.sha)
  ).slice(0, MAX_GIT_HISTORY_RECORDS);
}

function fileManifest(chunks: readonly CodeChunk[], files: Awaited<ReturnType<typeof scanCodebase>>['files']): Record<string, FileManifestEntry> {
  const chunksByPath = new Map<string, string[]>();
  for (const chunk of chunks) {
    const ids = chunksByPath.get(chunk.pathKey) ?? [];
    ids.push(chunk.id);
    chunksByPath.set(chunk.pathKey, ids);
  }
  return Object.fromEntries(
    files.map(file => [
      file.pathKey,
      {
        relativePath: file.relativePath,
        pathKey: file.pathKey,
        fileHash: file.fileHash,
        size: file.size,
        modifiedAtMs: file.modifiedAtMs,
        chunkIds: chunksByPath.get(file.pathKey) ?? []
      }
    ])
  );
}

function diffFiles(previous: IndexManifest | null, files: Awaited<ReturnType<typeof scanCodebase>>['files']): ChangedFiles {
  if (previous === null) {
    return { added: files.map(file => file.pathKey), modified: [], deleted: [], unchanged: [] };
  }
  const current = new Map(files.map(file => [file.pathKey, file]));
  const added: string[] = [];
  const modified: string[] = [];
  const unchanged: string[] = [];
  for (const file of files) {
    const old = previous.files[file.pathKey];
    if (old === undefined) added.push(file.pathKey);
    else if (old.fileHash === file.fileHash) unchanged.push(file.pathKey);
    else modified.push(file.pathKey);
  }
  const deleted = Object.keys(previous.files).filter(key => !current.has(key));
  return { added, modified, deleted, unchanged };
}

export class IndexingService {
  readonly #store: LanceGenerationStore;
  readonly #config: AppConfig;
  readonly #logger: Logger;
  readonly #progress = new Map<string, IndexProgress>();
  readonly #operationLimits = new Map<string, ReturnType<typeof pLimit>>();

  constructor(store: LanceGenerationStore, config: AppConfig, logger: Logger) {
    this.#store = store;
    this.#config = config;
    this.#logger = logger;
  }

  progress(codebaseId?: string): IndexProgress[] {
    const values = [...this.#progress.values()];
    return codebaseId === undefined ? values : values.filter(progress => progress.codebase === codebaseId);
  }

  async indexCodebase(input: IndexCodebaseInput): Promise<IndexOperationResult> {
    const started = performance.now();
    const root = await canonicalDirectory(input.path, input.signal);
    const name = safeCodebaseName(input.name ?? basename(root));
    const codebase: CodebaseIdentity = { id: codebaseId(name, root), name, root, rootKey: pathKey(root) };
    return this.#serialize(codebase.id, async () => {
      const existing = await this.#store.getActiveManifest(codebase.id);
      return this.#build(codebase, input, existing, started, false);
    });
  }

  async updateIndex(input: UpdateIndexInput): Promise<IndexOperationResult> {
    return this.#serialize(input.codebaseId, async () => {
      const manifest = await this.#store.getActiveManifest(input.codebaseId);
      if (manifest === null) throw new Error(`Codebase ${input.codebaseId} does not have an active index.`);
      const primary = Object.values(manifest.vectors)[0]?.fingerprint.provider ?? 'local';
      const updateInput: IndexCodebaseInput = {
        path: manifest.codebase.root,
        name: manifest.codebase.name,
        embeddingProvider: primary,
        buildLocalFallback: Object.values(manifest.vectors).some(vector => vector.fingerprint.provider === 'local'),
        includeGitHistory: manifest.git.enabled,
        ...(manifest.scanPolicy === undefined ? {} : {
          include: [...manifest.scanPolicy.include],
          exclude: [...manifest.scanPolicy.exclude]
        }),
        ...(input.allowRemoteSourceTransmission === undefined
          ? {}
          : { allowRemoteSourceTransmission: input.allowRemoteSourceTransmission }),
        ...(input.signal === undefined ? {} : { signal: input.signal })
      };
      return this.#build(
        manifest.codebase,
        updateInput,
        manifest,
        performance.now(),
        true
      );
    });
  }

  async prepareLocalFallback(codebaseIdValue: string, signal?: AbortSignal): Promise<IndexOperationResult> {
    return this.#serialize(codebaseIdValue, () => this.#prepareLocalFallbackUnlocked(codebaseIdValue, signal));
  }

  async #prepareLocalFallbackUnlocked(codebaseIdValue: string, signal?: AbortSignal): Promise<IndexOperationResult> {
    const started = performance.now();
    const manifest = await this.#store.getActiveManifest(codebaseIdValue);
    if (manifest === null) throw new Error(`Codebase ${codebaseIdValue} does not have an active index.`);
    this.#setProgress(codebaseIdValue, 'embedding', 0, manifest.chunkCount, 'Building explicit local fallback index.');
    try {
      const chunks = await this.#store.readAllChunks(codebaseIdValue);
      const vectors: BuiltVectorSet[] = [];
      for (const existing of Object.values(manifest.vectors)) {
        if (existing.fingerprint.provider === 'local') continue;
        vectors.push({
          fingerprint: existing.fingerprint,
          records: await this.#store.readAllVectors(codebaseIdValue, existing.fingerprint)
        });
      }
      const local = this.#provider('local', false);
      vectors.push(await this.#embedAll(local, chunks, signal));
      const gitRecords = await this.#store.readAllGitHistory(codebaseIdValue);
      signal?.throwIfAborted();
      const activated = await this.#activateSnapshot(manifest, chunks, vectors, gitRecords, signal);
      await this.#store.cleanup(codebaseIdValue).catch(() => undefined);
      this.#setProgress(codebaseIdValue, 'idle', chunks.length, chunks.length, 'Local fallback index ready.');
      await this.#store.recordLastFailure(codebaseIdValue, '').catch(() => undefined);
      return {
        manifest: activated,
        warnings: [],
        degraded: false,
        scan: {
          files: activated.fileCount,
          chunks: activated.chunkCount,
          added: 0,
          modified: 0,
          deleted: 0,
          unchanged: activated.fileCount
        },
        providers: vectors.map(vector => `${vector.fingerprint.provider}:${embeddingFingerprintId(vector.fingerprint)}`),
        timingsMs: { total: performance.now() - started }
      };
    } catch (error) {
      const message = sanitizeLogText(error instanceof Error ? error.message : 'Local fallback build failed.');
      this.#setProgress(codebaseIdValue, 'failed', 0, 0, message, message);
      await this.#store.recordLastFailure(codebaseIdValue, message).catch(() => undefined);
      throw error;
    }
  }

  async clearIndex(
    codebaseIdValue: string,
    options: { fingerprintId?: string; allIndexes?: boolean; signal?: AbortSignal }
  ): Promise<ClearIndexResult> {
    return this.#serialize(codebaseIdValue, () => this.#clearIndexUnlocked(codebaseIdValue, options));
  }

  async #clearIndexUnlocked(
    codebaseIdValue: string,
    options: { fingerprintId?: string; allIndexes?: boolean; signal?: AbortSignal }
  ): Promise<ClearIndexResult> {
    options.signal?.throwIfAborted();
    const manifest = await this.#store.getActiveManifest(codebaseIdValue);
    if (manifest === null) throw new Error(`Codebase ${codebaseIdValue} does not have an active index.`);
    if (options.allIndexes === true) {
      if (options.fingerprintId !== undefined) throw new Error('Specify either allIndexes or fingerprintId, never both.');
      const deleted = await this.#store.deleteCodebase(codebaseIdValue);
      if (!deleted) throw new Error('The selected codebase index disappeared before deletion.');
      this.#progress.delete(codebaseIdValue);
      return { codebaseId: codebaseIdValue, deletedAll: true, removedFingerprint: '', activeManifest: null };
    }
    const fingerprintId = options.fingerprintId;
    if (fingerprintId === undefined || !/^[0-9a-f]{64}$/u.test(fingerprintId)) {
      throw new Error('Clearing one vector index requires its exact 64-character embedding fingerprint.');
    }
    if (manifest.vectors[fingerprintId] === undefined) throw new Error('The exact embedding fingerprint was not found.');
    const chunks = await this.#store.readAllChunks(codebaseIdValue);
    const vectors: BuiltVectorSet[] = [];
    for (const [id, existing] of Object.entries(manifest.vectors)) {
      if (id === fingerprintId) continue;
      vectors.push({
        fingerprint: existing.fingerprint,
        records: await this.#store.readAllVectors(codebaseIdValue, existing.fingerprint)
      });
    }
    const gitRecords = await this.#store.readAllGitHistory(codebaseIdValue);
    options.signal?.throwIfAborted();
    const activated = await this.#activateSnapshot(manifest, chunks, vectors, gitRecords, options.signal);
    await this.#store.cleanup(codebaseIdValue).catch(() => undefined);
    return {
      codebaseId: codebaseIdValue,
      deletedAll: false,
      removedFingerprint: fingerprintId,
      activeManifest: activated
    };
  }

  async #build(
    codebase: CodebaseIdentity,
    input: IndexCodebaseInput,
    previous: IndexManifest | null,
    started: number,
    incremental: boolean
  ): Promise<IndexOperationResult> {
    const warnings: string[] = [];
    const timingsMs: Record<string, number> = {};
    let stage: StagedGeneration | null = null;
    this.#setProgress(codebase.id, 'scanning', 0, 1, 'Scanning repository.');
    try {
      const scanStarted = performance.now();
      const scan = await scanCodebase(codebase.root, {
        maxFileBytes: this.#config.maxFileBytes,
        maxFiles: this.#config.maxFiles,
        maxTotalSourceBytes: this.#config.maxTotalSourceBytes,
        excludedAbsoluteRoots: [this.#config.dataDir, this.#config.modelCacheDir],
        ...(input.include === undefined ? {} : { include: input.include }),
        ...(input.exclude === undefined ? {} : { exclude: input.exclude }),
        ...(input.signal === undefined ? {} : { signal: input.signal })
      });
      timingsMs.scanning = performance.now() - scanStarted;
      const reusablePrevious = previous?.chunkerFingerprint === chunkerFingerprint() ? previous : null;
      const changes = diffFiles(reusablePrevious, scan.files);
      this.#setProgress(codebase.id, 'chunking', 0, scan.files.length, 'Extracting semantic chunks.');
      const chunkStarted = performance.now();
      const chunks = await this.#chunksForScan(codebase.id, scan.files, reusablePrevious, changes, input.signal);
      if (chunks.length > this.#config.maxChunks) {
        throw new Error(
          `Index contains ${String(chunks.length)} chunks, exceeding the configured ${String(this.#config.maxChunks)}-chunk limit.`
        );
      }
      timingsMs.chunking = performance.now() - chunkStarted;
      this.#setProgress(codebase.id, 'embedding', 0, chunks.length, 'Preparing compatible vector indexes.');
      const embeddingStarted = performance.now();
      const vectors = incremental && previous !== null
        ? await this.#incrementalVectors(chunks, previous, input, warnings)
        : await this.#initialVectors(chunks, input, warnings);
      timingsMs.embedding = performance.now() - embeddingStarted;

      let gitEnabled = false;
      let gitRecords: GitHistoryRecord[] = [];
      let gitHead = '';
      let gitCursor: IndexManifest['git']['cursor'];
      if (input.includeGitHistory === true) {
        const previousGitRecords = previous?.git.enabled === true
          ? await this.#store.readAllGitHistory(codebase.id)
          : [];
        try {
          const collected = await collectGitHistory(codebase.root, {
            codebaseId: codebase.id,
            includeAuthorName: true,
            includeAuthorEmail: false,
            ...(previous?.git.cursor === undefined ? {} : { cursor: previous.git.cursor }),
            ...(input.signal === undefined ? {} : { signal: input.signal })
          });
          if (collected.truncated) {
            warnings.push('Git history window was truncated; only the newest '
              + String(collected.stats.indexedCommits) + ' commits were indexed.');
          }
          gitEnabled = true;
          gitRecords = collected.mode === 'rebuild'
            ? collected.records.slice(0, MAX_GIT_HISTORY_RECORDS)
            : collected.mode === 'unchanged'
              ? previousGitRecords
              : mergeGitRecords(previousGitRecords, collected.records);
          gitHead = collected.head;
          gitCursor = collected.cursor;
        } catch (error) {
          rethrowIfCancelled(error, input.signal);
          if (previous?.git.enabled === true) {
            gitEnabled = true;
            gitRecords = previousGitRecords;
            gitHead = previous.git.lastCommit;
            gitCursor = previous.git.cursor;
            warnings.push(`Git history refresh failed; the prior bounded history was preserved: ${error instanceof Error ? error.message : 'collection failed'}`);
          } else {
            warnings.push(`Git history was not indexed: ${error instanceof Error ? error.message : 'collection failed'}`);
          }
        }
      }

      input.signal?.throwIfAborted();
      this.#setProgress(codebase.id, 'writing', 0, chunks.length, 'Writing staging generation.');
      const vectorInputs: VectorSetInput[] = vectors.map(vector => ({
        fingerprint: vector.fingerprint,
        records: vector.records
      }));
      stage = await this.#store.createGeneration({
        codebase,
        chunks,
        vectors: vectorInputs,
        git: { enabled: gitEnabled, records: gitRecords }
      });
      const now = new Date().toISOString();
      const vectorManifests = Object.fromEntries(
        vectors.map(vector => {
          const id = embeddingFingerprintId(vector.fingerprint);
          const staged = stage?.vectorTables[id];
          if (staged === undefined) throw new Error(`Staging vector table ${id} is missing.`);
          return [
            id,
            {
              fingerprintId: id,
              fingerprint: vector.fingerprint,
              tableName: staged.tableName,
              chunkCount: vector.records.length,
              builtAt: now
            }
          ];
        })
      );
      const manifest: IndexManifest = {
        schemaVersion: INDEX_SCHEMA_VERSION,
        generation: stage.generation,
        createdAt: now,
        activatedAt: now,
        codebase,
        chunkerFingerprint: chunkerFingerprint(),
        lexicalTable: stage.lexicalTable,
        files: fileManifest(chunks, scan.files),
        scanPolicy: {
          include: [...(input.include ?? [])],
          exclude: [...(input.exclude ?? [])]
        },
        vectors: vectorManifests,
        git: {
          enabled: gitEnabled,
          commitCount: gitRecords.length,
          lastCommit: gitHead,
          tableName: stage.gitTable,
          ...(gitCursor === undefined ? {} : { cursor: gitCursor })
        },
        fileCount: scan.files.length,
        chunkCount: chunks.length,
        lastIndexedAt: now
      };
      this.#setProgress(codebase.id, 'activating', chunks.length, chunks.length, 'Validating and activating generation.');
      input.signal?.throwIfAborted();
      const activated = await this.#store.commitGeneration(stage, manifest, {
        expectedActiveGeneration: previous?.generation ?? null,
        ...(input.signal === undefined ? {} : { signal: input.signal })
      });
      stage = null;
      await this.#store.cleanup(codebase.id).catch(() => undefined);
      timingsMs.total = performance.now() - started;
      this.#setProgress(codebase.id, 'idle', chunks.length, chunks.length, 'Index ready.');
      await this.#store.recordLastFailure(codebase.id, '').catch(() => undefined);
      return {
        manifest: activated,
        warnings,
        degraded: vectors.length === 0,
        scan: {
          files: scan.files.length,
          chunks: chunks.length,
          added: changes.added.length,
          modified: changes.modified.length,
          deleted: changes.deleted.length,
          unchanged: changes.unchanged.length
        },
        providers: vectors.map(vector => `${vector.fingerprint.provider}:${embeddingFingerprintId(vector.fingerprint)}`),
        timingsMs
      };
    } catch (error) {
      if (stage !== null) await this.#store.discardGeneration(stage).catch(() => undefined);
      const message = sanitizeLogText(error instanceof Error ? error.message : 'Indexing failed.');
      this.#setProgress(codebase.id, 'failed', 0, 0, message, message);
      await this.#store.recordLastFailure(codebase.id, message).catch(() => undefined);
      this.#logger.error('Index build failed; prior active generation was preserved.', {
        codebaseId: codebase.id,
        error: message
      });
      throw error;
    }
  }

  async #chunksForScan(
    codebaseIdValue: string,
    files: Awaited<ReturnType<typeof scanCodebase>>['files'],
    previous: IndexManifest | null,
    changes: ChangedFiles,
    signal?: AbortSignal
  ): Promise<CodeChunk[]> {
    const oldChunks = previous === null ? [] : await this.#store.readAllChunks(codebaseIdValue);
    const unchanged = new Set(changes.unchanged);
    const chunks: CodeChunk[] = oldChunks.filter(chunk => unchanged.has(chunk.pathKey));
    const changed = files.filter(file => !unchanged.has(file.pathKey));
    const limit = pLimit(Math.max(1, Math.min(4, this.#config.watcherEnabled ? 4 : 2)));
    let completedFiles = 0;
    const extracted = await Promise.all(
      changed.map(file =>
        limit(async () => {
          signal?.throwIfAborted();
          const value = await chunkFile(file, codebaseIdValue);
          completedFiles += 1;
          this.#setProgress(codebaseIdValue, 'chunking', completedFiles, changed.length, 'Extracting semantic chunks.');
          return value;
        })
      )
    );
    chunks.push(...extracted.flat());
    chunks.sort(
      (left, right) =>
        left.pathKey.localeCompare(right.pathKey, 'en') || left.startLine - right.startLine || left.id.localeCompare(right.id, 'en')
    );
    return chunks;
  }

  async #initialVectors(
    chunks: readonly CodeChunk[],
    input: IndexCodebaseInput,
    warnings: string[]
  ): Promise<BuiltVectorSet[]> {
    const providers: EmbeddingProvider[] = [];
    if (input.embeddingProvider === 'local') providers.push(this.#provider('local', false));
    else if (
      input.allowRemoteSourceTransmission === true &&
      this.#config.openRouter.sourceTransmissionDefault === 'allow'
    ) {
      providers.push(this.#provider('openrouter', true));
    } else {
      warnings.push(
        'Remote embedding was not explicitly allowed: both the global source-transmission policy and per-operation consent must allow it.'
      );
    }
    if (input.buildLocalFallback === true && !providers.some(provider => provider.name === 'local')) {
      providers.push(this.#provider('local', false));
    }
    const built: BuiltVectorSet[] = [];
    for (const provider of providers) {
      try {
        built.push(await this.#embedAll(provider, chunks, input.signal));
      } catch (error) {
        rethrowIfCancelled(error, input.signal);
        if (provider.name === 'openrouter') {
          warnings.push(`Remote embedding unavailable; lexical index remains available: ${error instanceof Error ? error.message : 'provider failed'}`);
        } else {
          throw error;
        }
      }
    }
    return built;
  }

  async #incrementalVectors(
    chunks: readonly CodeChunk[],
    previous: IndexManifest,
    input: IndexCodebaseInput,
    warnings: string[]
  ): Promise<BuiltVectorSet[]> {
    const result: BuiltVectorSet[] = [];
    for (const vectorManifest of Object.values(previous.vectors)) {
      const provider = this.#provider(
        vectorManifest.fingerprint.provider,
        vectorManifest.fingerprint.provider === 'openrouter' && input.allowRemoteSourceTransmission === true
      );
      const liveFingerprint = await provider.fingerprint();
      if (!embeddingFingerprintsEqual(liveFingerprint, vectorManifest.fingerprint)) {
        throw new Error(`Provider fingerprint changed for ${vectorManifest.fingerprintId}; a separate reindex is required.`);
      }
      const old = await this.#store.readAllVectors(previous.codebase.id, vectorManifest.fingerprint);
      const oldById = new Map(old.map(record => [record.chunk.id, record]));
      const records: VectorRecord[] = [];
      const missing: CodeChunk[] = [];
      for (const chunk of chunks) {
        const reusable = oldById.get(chunk.id);
        if (reusable !== undefined && reusable.chunk.contentHash === chunk.contentHash) records.push({ chunk, vector: reusable.vector });
        else missing.push(chunk);
      }
      if (missing.length > 0) {
        if (
          provider.name === 'openrouter' &&
          (input.allowRemoteSourceTransmission !== true || this.#config.openRouter.sourceTransmissionDefault !== 'allow')
        ) {
          throw new Error(
            'Remote update requires both global source-transmission allowance and explicit operation consent; prior generation remains active.'
          );
        }
        const embedded = await this.#embedAll(provider, missing, input.signal);
        records.push(...embedded.records);
      }
      result.push({ fingerprint: liveFingerprint, records });
    }
    if (result.length === 0) warnings.push('No vector index is available; update activated in lexical-only degraded mode.');
    return result;
  }

  async #embedAll(provider: EmbeddingProvider, chunks: readonly CodeChunk[], signal?: AbortSignal): Promise<BuiltVectorSet> {
    const vectors = await provider.embedDocuments(
      chunks.map(chunk => chunk.searchText),
      {
        ...(signal === undefined ? {} : { signal }),
        onProgress: progress =>
          this.#setProgress(
            chunks[0]?.codebaseId ?? 'unassigned',
            'embedding',
            progress.completed,
            progress.total,
            `Embedding with ${provider.name}.`
          )
      }
    );
    if (vectors.length !== chunks.length) throw new Error(`${provider.name} returned an incomplete embedding batch.`);
    const fingerprint = await provider.fingerprint();
    return {
      fingerprint,
      records: chunks.map((chunk, index) => {
        const vector = vectors[index];
        if (vector === undefined || vector.length !== fingerprint.dimension) {
          throw new Error(`${provider.name} returned an incompatible vector dimension.`);
        }
        return { chunk, vector };
      })
    };
  }

  async #activateSnapshot(
    previous: IndexManifest,
    chunks: readonly CodeChunk[],
    vectors: readonly BuiltVectorSet[],
    gitRecords: Awaited<ReturnType<LanceGenerationStore['readAllGitHistory']>>,
    signal?: AbortSignal
  ): Promise<IndexManifest> {
    let stage: StagedGeneration | null = null;
    try {
      signal?.throwIfAborted();
      stage = await this.#store.createGeneration({
        codebase: previous.codebase,
        chunks,
        vectors: vectors.map(vector => ({ fingerprint: vector.fingerprint, records: vector.records })),
        git: { enabled: previous.git.enabled, records: gitRecords }
      });
      const now = new Date().toISOString();
      const vectorManifests = Object.fromEntries(
        vectors.map(vector => {
          const id = embeddingFingerprintId(vector.fingerprint);
          const staged = stage?.vectorTables[id];
          if (staged === undefined) throw new Error(`Staging vector table ${id} is missing.`);
          return [id, {
            fingerprintId: id,
            fingerprint: vector.fingerprint,
            tableName: staged.tableName,
            chunkCount: vector.records.length,
            builtAt: now
          }];
        })
      );
      const next: IndexManifest = {
        ...previous,
        generation: stage.generation,
        createdAt: now,
        activatedAt: now,
        lexicalTable: stage.lexicalTable,
        vectors: vectorManifests,
        git: { ...previous.git, tableName: stage.gitTable, commitCount: gitRecords.length },
        lastIndexedAt: now
      };
      signal?.throwIfAborted();
      const activated = await this.#store.commitGeneration(stage, next, {
        expectedActiveGeneration: previous.generation,
        ...(signal === undefined ? {} : { signal })
      });
      stage = null;
      return activated;
    } catch (error) {
      if (stage !== null) await this.#store.discardGeneration(stage).catch(() => undefined);
      throw error;
    }
  }

  #provider(name: 'local' | 'openrouter', allowRemoteSourceTransmission: boolean): EmbeddingProvider {
    return name === 'local'
      ? new MiniLmEmbeddingProvider(this.#config)
      : new OpenRouterEmbeddingProvider(this.#config.openRouter, {
          allowSourceTransmission:
            allowRemoteSourceTransmission && this.#config.openRouter.sourceTransmissionDefault === 'allow'
        });
  }

  #serialize<T>(codebaseIdValue: string, operation: () => Promise<T>): Promise<T> {
    let limit = this.#operationLimits.get(codebaseIdValue);
    if (limit === undefined) {
      limit = pLimit(1);
      this.#operationLimits.set(codebaseIdValue, limit);
    }
    return limit(operation);
  }

  #setProgress(
    codebase: string,
    phase: IndexPhase,
    completed: number,
    total: number,
    message: string,
    lastFailure = ''
  ): void {
    const existing = this.#progress.get(codebase);
    const now = new Date().toISOString();
    this.#progress.set(codebase, {
      codebase,
      phase,
      completed,
      total,
      message,
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
      lastFailure
    });
  }
}
