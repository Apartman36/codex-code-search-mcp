import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm
} from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import {
  Index,
  MatchQuery,
  Operator,
  connect,
  makeArrowTable,
  type Connection,
  type Table
} from '@lancedb/lancedb';
import type { Schema } from 'apache-arrow';
import { INDEX_SCHEMA_VERSION } from '../constants.js';
import type { Logger } from '../logging/logger.js';
import type {
  CodeChunk,
  EmbeddingFingerprint,
  GitHistoryRecord,
  IndexManifest,
  RegistryFile
} from '../types.js';
import { writeJsonAtomic } from '../utils/atomic-file.js';
import { canonicalJson } from '../utils/canonical-json.js';
import { CodeSearchError } from '../utils/errors.js';
import { sha256 } from '../utils/hash.js';
import {
  assertValidEmbeddingFingerprint,
  embeddingFingerprintId,
  embeddingFingerprintsEqual
} from './fingerprint.js';
import { assertDescendant, assertStorageComponent, assertTableName, StoragePaths } from './paths.js';
import {
  CHUNK_COLUMNS,
  GIT_COLUMNS,
  chunkToRow,
  gitHistorySchema,
  gitHistoryToRow,
  lexicalSchema,
  rowToChunk,
  rowToGitHistory,
  vectorSchema,
  vectorToRow
} from './schema.js';
import type {
  CleanupResult,
  CreateGenerationInput,
  CurrentGenerationPointer,
  GitSearchHit,
  LexicalSearchHit,
  RegistrySnapshot,
  StagedGeneration,
  StorageFilter,
  StorageOptions,
  StorageSearchOptions,
  StorageStatus,
  VectorRecord,
  VectorSearchHit,
  VectorTableStatus
} from './types.js';
import {
  assertChunk,
  assertFingerprintCompatibility,
  assertGitRecord,
  validateCurrentPointer,
  validateManifest,
  validateRegistry
} from './validation.js';
import { WriterLock } from './writer-lock.js';

const DEFAULT_BATCH_SIZE = 1_024;
const DEFAULT_KEEP_GENERATIONS = 2;
const DEFAULT_LOCK_STALE_MS = 120_000;
const DEFAULT_VECTOR_INDEX_THRESHOLD = 10_000;
const FTS_INDEX_NAME = 'search_text_fts';
const GIT_FTS_INDEX_NAME = 'git_search_text_fts';
const VECTOR_INDEX_NAME = 'vector_cosine';
const MAX_QUERY_LENGTH = 8_192;
const MAX_RESULT_LIMIT = 1_000;

const silentLogger: Logger = {
  debug: () => undefined,
  error: () => undefined,
  info: () => undefined,
  warn: () => undefined
};

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === code;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return false;
    throw error;
  }
}

function emptyRegistry(): RegistryFile {
  return { schemaVersion: INDEX_SCHEMA_VERSION, codebases: {} };
}

function generationId(): string {
  const timestamp = new Date().toISOString().replace(/[-:.TZ]/gu, '').slice(0, 17);
  return `${timestamp}-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

function ensureLimit(value: number | undefined): number {
  const limit = value ?? 30;
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > MAX_RESULT_LIMIT) {
    throw new CodeSearchError('INVALID_LIMIT', `Storage search limit must be between 1 and ${MAX_RESULT_LIMIT}.`);
  }
  return limit;
}

function ensureQuery(query: string): string {
  const trimmed = query.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_QUERY_LENGTH || trimmed.includes('\0')) {
    throw new CodeSearchError('INVALID_QUERY', `Search query must contain 1 to ${MAX_QUERY_LENGTH} characters.`);
  }
  return trimmed;
}

function sqlLiteral(value: string): string {
  if (value.includes('\0')) {
    throw new CodeSearchError('INVALID_FILTER', 'Storage filter contains a null character.');
  }
  return `'${value.replaceAll("'", "''")}'`;
}

function filterPredicate(filter: StorageFilter | undefined): string | undefined {
  if (filter === undefined) return undefined;
  const predicates: string[] = [];
  if (filter.includeTests === false) predicates.push('isTest = false');
  if (filter.languages !== undefined && filter.languages.length > 0) {
    const languages = [...new Set(filter.languages.map(value => value.trim()).filter(Boolean))];
    if (languages.length > 0) {
      predicates.push(`language IN (${languages.map(sqlLiteral).join(', ')})`);
    }
  }
  if (filter.pathPrefix !== undefined && filter.pathPrefix.length > 0) {
    predicates.push(`starts_with(pathKey, ${sqlLiteral(filter.pathPrefix)})`);
  }
  return predicates.length === 0 ? undefined : predicates.join(' AND ');
}

function chunksFromRows(rows: unknown[]): CodeChunk[] {
  return rows.map(rowToChunk);
}

function scoreFromRow(row: unknown): number {
  const value = (row as Record<string, unknown>)._score;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function distanceFromRow(row: unknown): number {
  const value = (row as Record<string, unknown>)._distance;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CodeSearchError('STORAGE_CORRUPT', 'Vector search returned an invalid distance.');
  }
  return value;
}

function assertUniqueIds<T>(values: readonly T[], id: (value: T) => string, label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    const key = id(value);
    if (seen.has(key)) {
      throw new CodeSearchError('DUPLICATE_STORAGE_ROW', `${label} contains duplicate row IDs.`);
    }
    seen.add(key);
  }
}

function vectorValues(value: unknown): number[] {
  if (Array.isArray(value)) return value.map(Number);
  if (value !== null && typeof value === 'object' && Symbol.iterator in value) {
    return Array.from(value as Iterable<unknown>, Number);
  }
  throw new CodeSearchError('STORAGE_CORRUPT', 'Stored vector has an invalid representation.');
}

export class LanceGenerationStore {
  readonly #paths: StoragePaths;
  readonly #writerLock: WriterLock;
  readonly #logger: Logger;
  readonly #batchSize: number;
  readonly #keepGenerations: number;
  readonly #vectorIndexThreshold: number;

  public constructor(options: StorageOptions, logger: Logger = silentLogger) {
    const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    const keepGenerations = options.keepGenerations ?? DEFAULT_KEEP_GENERATIONS;
    const vectorIndexThreshold = options.createVectorIndexAtRows ?? DEFAULT_VECTOR_INDEX_THRESHOLD;
    const lockStaleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
      throw new CodeSearchError('INVALID_STORAGE_CONFIG', 'Storage batch size must be a positive integer.');
    }
    if (!Number.isSafeInteger(keepGenerations) || keepGenerations < 1) {
      throw new CodeSearchError('INVALID_STORAGE_CONFIG', 'At least one generation must be retained.');
    }
    if (!Number.isSafeInteger(vectorIndexThreshold) || vectorIndexThreshold < 1) {
      throw new CodeSearchError('INVALID_STORAGE_CONFIG', 'Vector index threshold must be a positive integer.');
    }
    if (!Number.isSafeInteger(lockStaleMs) || lockStaleMs < 10_000) {
      throw new CodeSearchError('INVALID_STORAGE_CONFIG', 'Writer lock stale time must be at least 10 seconds.');
    }
    this.#paths = new StoragePaths(options.dataDir);
    this.#writerLock = new WriterLock({
      rootDir: this.#paths.root,
      staleMs: lockStaleMs
    });
    this.#logger = logger;
    this.#batchSize = batchSize;
    this.#keepGenerations = keepGenerations;
    this.#vectorIndexThreshold = vectorIndexThreshold;
  }

  public get rootDir(): string {
    return this.#paths.root;
  }

  public async initialize(): Promise<void> {
    await this.#writerLock.run(async () => {
      await mkdir(this.#paths.codebases, { recursive: true });
      if (await exists(this.#paths.registry)) {
        try {
          await this.#readRegistryFile();
        } catch (error) {
          this.#logger.warn('Corrupt registry will be rebuilt from authoritative generation pointers.', {
            error: error instanceof Error ? error.message : 'registry validation failed'
          });
        }
      }
      await writeJsonAtomic(this.#paths.registry, await this.#registryFromPointers());
    });
  }

  public async getRegistry(): Promise<RegistrySnapshot> {
    let registry = emptyRegistry();
    try {
      registry = await this.#readRegistryFile();
    } catch (error) {
      this.#logger.warn('Registry read failed; using authoritative generation pointers.', {
        error: error instanceof Error ? error.message : 'registry validation failed'
      });
    }
    const recovered = await this.#registryFromPointers();
    let recoveredEntries = 0;
    const keys = new Set([...Object.keys(registry.codebases), ...Object.keys(recovered.codebases)]);
    for (const codebaseId of keys) {
      const entry = recovered.codebases[codebaseId];
      const existing = registry.codebases[codebaseId];
      if (
        entry === undefined ||
        existing === undefined ||
        existing.activeGeneration !== entry.activeGeneration ||
        existing.manifestPath !== entry.manifestPath
      ) {
        recoveredEntries += 1;
      }
    }
    return { registry: recovered, recoveredEntries };
  }

  public async repairRegistry(): Promise<RegistrySnapshot> {
    return this.#writerLock.run(async () => {
      const snapshot = await this.getRegistry();
      await writeJsonAtomic(this.#paths.registry, snapshot.registry);
      return snapshot;
    });
  }

  public async createGeneration(input: CreateGenerationInput): Promise<StagedGeneration> {
    return this.#writerLock.run(async () => {
      const generation = assertStorageComponent(input.generation ?? generationId(), 'Generation');
      const codebaseId = assertStorageComponent(input.codebase.id, 'Codebase ID');
      const lexicalTable = assertTableName(input.lexicalTable ?? 'chunks');
      const gitEnabled = input.git?.enabled ?? false;
      const gitTable = assertTableName(input.git?.tableName ?? 'git_history');
      const stageToken = randomUUID().replaceAll('-', '');
      const stageDirectory = this.#paths.stage(codebaseId, generation, stageToken);
      const finalDirectory = this.#paths.generation(codebaseId, generation);
      if (await exists(finalDirectory)) {
        throw new CodeSearchError('GENERATION_EXISTS', 'The requested immutable generation already exists.');
      }

      const chunks = input.chunks ?? [];
      assertUniqueIds(chunks, chunk => chunk.id, 'Chunk batch');
      for (const chunk of chunks) assertChunk(chunk, codebaseId);

      const vectorTables: StagedGeneration['vectorTables'] = {};
      const tableNames = new Set([lexicalTable]);
      for (const vectorSet of input.vectors ?? []) {
        assertValidEmbeddingFingerprint(vectorSet.fingerprint);
        const calculatedId = embeddingFingerprintId(vectorSet.fingerprint);
        if (vectorSet.fingerprintId !== undefined && vectorSet.fingerprintId !== calculatedId) {
          throw new CodeSearchError('FINGERPRINT_MISMATCH', 'Supplied embedding fingerprint ID is invalid.');
        }
        if (vectorTables[calculatedId] !== undefined) {
          throw new CodeSearchError('DUPLICATE_FINGERPRINT', 'A vector fingerprint appears more than once.');
        }
        const tableName = assertTableName(vectorSet.tableName ?? `vec_${calculatedId.slice(0, 24)}`);
        if (tableNames.has(tableName)) {
          throw new CodeSearchError('DUPLICATE_TABLE_NAME', 'Generation contains duplicate LanceDB table names.');
        }
        tableNames.add(tableName);
        vectorTables[calculatedId] = {
          fingerprintId: calculatedId,
          fingerprint: vectorSet.fingerprint,
          tableName
        };
        this.#assertVectorRecords(vectorSet.records ?? [], vectorSet.fingerprint, codebaseId);
      }
      if (gitEnabled && tableNames.has(gitTable)) {
        throw new CodeSearchError('DUPLICATE_TABLE_NAME', 'Git history table conflicts with another table.');
      }
      for (const record of input.git?.records ?? []) assertGitRecord(record, codebaseId);
      assertUniqueIds(input.git?.records ?? [], record => record.id, 'Git history batch');

      const handle: StagedGeneration = {
        codebase: input.codebase,
        generation,
        lexicalTable,
        vectorTables,
        gitTable,
        gitEnabled,
        stageToken
      };

      await mkdir(this.#paths.databaseIn(stageDirectory), { recursive: true });
      let connection: Connection | undefined;
      const opened: Table[] = [];
      try {
        connection = await connect(this.#paths.databaseIn(stageDirectory));
        const lexical = await this.#createEmptyTable(connection, lexicalTable, lexicalSchema());
        opened.push(lexical);
        await this.#addRows(lexical, chunks.map(chunkToRow), lexicalSchema());

        for (const vectorSet of input.vectors ?? []) {
          const fingerprintId = embeddingFingerprintId(vectorSet.fingerprint);
          const metadata = vectorTables[fingerprintId];
          if (metadata === undefined) throw new Error('Vector stage metadata unexpectedly missing.');
          const schema = vectorSchema(vectorSet.fingerprint.dimension);
          const table = await this.#createEmptyTable(connection, metadata.tableName, schema);
          opened.push(table);
          await this.#addRows(
            table,
            (vectorSet.records ?? []).map(record => vectorToRow(record, fingerprintId)),
            schema
          );
        }

        if (gitEnabled) {
          const git = await this.#createEmptyTable(connection, gitTable, gitHistorySchema());
          opened.push(git);
          await this.#addRows(git, (input.git?.records ?? []).map(gitHistoryToRow), gitHistorySchema());
        }
        await writeJsonAtomic(join(stageDirectory, 'stage.json'), {
          schemaVersion: INDEX_SCHEMA_VERSION,
          createdAt: new Date().toISOString(),
          handle
        });
      } catch (error) {
        for (const table of opened) table.close();
        connection?.close();
        await rm(stageDirectory, { recursive: true, force: true });
        throw error;
      }
      for (const table of opened) table.close();
      connection.close();
      this.#logger.info('Created staged index generation.', {
        codebaseId,
        generation,
        chunks: chunks.length,
        vectorTables: Object.keys(vectorTables).length
      });
      return handle;
    });
  }

  public async upsertChunks(stage: StagedGeneration, chunks: readonly CodeChunk[]): Promise<void> {
    if (chunks.length === 0) return;
    await this.#writerLock.run(async () => {
      const stageDirectory = await this.#validateStage(stage);
      assertUniqueIds(chunks, chunk => chunk.id, 'Chunk batch');
      for (const chunk of chunks) assertChunk(chunk, stage.codebase.id);
      await this.#withStageDatabase(stageDirectory, async connection => {
        const table = await connection.openTable(stage.lexicalTable);
        try {
          await this.#mergeRows(table, chunks.map(chunkToRow), lexicalSchema());
        } finally {
          table.close();
        }
      });
    });
  }

  public async upsertVectors(
    stage: StagedGeneration,
    fingerprint: EmbeddingFingerprint,
    records: readonly VectorRecord[]
  ): Promise<void> {
    if (records.length === 0) return;
    await this.#writerLock.run(async () => {
      const stageDirectory = await this.#validateStage(stage);
      const fingerprintId = embeddingFingerprintId(fingerprint);
      const metadata = stage.vectorTables[fingerprintId];
      if (metadata === undefined || !embeddingFingerprintsEqual(metadata.fingerprint, fingerprint)) {
        throw new CodeSearchError('FINGERPRINT_MISMATCH', 'Vector fingerprint is not present in this generation.');
      }
      this.#assertVectorRecords(records, fingerprint, stage.codebase.id);
      await this.#withStageDatabase(stageDirectory, async connection => {
        const table = await connection.openTable(metadata.tableName);
        try {
          await this.#mergeRows(
            table,
            records.map(record => vectorToRow(record, fingerprintId)),
            vectorSchema(fingerprint.dimension)
          );
        } finally {
          table.close();
        }
      });
    });
  }

  public async upsertGitHistory(stage: StagedGeneration, records: readonly GitHistoryRecord[]): Promise<void> {
    if (records.length === 0) return;
    if (!stage.gitEnabled) {
      throw new CodeSearchError('GIT_INDEX_DISABLED', 'This generation has no Git history table.');
    }
    await this.#writerLock.run(async () => {
      const stageDirectory = await this.#validateStage(stage);
      assertUniqueIds(records, record => record.id, 'Git history batch');
      for (const record of records) assertGitRecord(record, stage.codebase.id);
      await this.#withStageDatabase(stageDirectory, async connection => {
        const table = await connection.openTable(stage.gitTable);
        try {
          await this.#mergeRows(table, records.map(gitHistoryToRow), gitHistorySchema());
        } finally {
          table.close();
        }
      });
    });
  }

  public async deleteChunks(stage: StagedGeneration, chunkIds: readonly string[]): Promise<number> {
    return this.#deleteChunkRows(stage, 'id', chunkIds);
  }

  public async deleteChunksByPathKeys(stage: StagedGeneration, pathKeys: readonly string[]): Promise<number> {
    return this.#deleteChunkRows(stage, 'pathKey', pathKeys);
  }

  public async deleteGitHistory(stage: StagedGeneration, recordIds: readonly string[]): Promise<number> {
    if (!stage.gitEnabled || recordIds.length === 0) return 0;
    return this.#writerLock.run(async () => {
      const stageDirectory = await this.#validateStage(stage);
      return this.#withStageDatabase(stageDirectory, async connection => {
        const table = await connection.openTable(stage.gitTable);
        try {
          return this.#deleteValues(table, 'id', recordIds);
        } finally {
          table.close();
        }
      });
    });
  }

  public async commitGeneration(
    stage: StagedGeneration,
    manifestInput: IndexManifest,
    options: { expectedActiveGeneration?: string | null; signal?: AbortSignal } = {}
  ): Promise<IndexManifest> {
    return this.#writerLock.run(async () => {
      options.signal?.throwIfAborted();
      const stageDirectory = await this.#validateStage(stage);
      const finalDirectory = this.#paths.generation(stage.codebase.id, stage.generation);
      if (await exists(finalDirectory)) {
        throw new CodeSearchError('GENERATION_EXISTS', 'Immutable generation already exists and cannot be overwritten.');
      }
      const activatedAt = new Date().toISOString();
      const manifest: IndexManifest = {
        ...manifestInput,
        schemaVersion: INDEX_SCHEMA_VERSION,
        generation: stage.generation,
        activatedAt,
        codebase: stage.codebase,
        lexicalTable: stage.lexicalTable
      };
      validateManifest(manifest, stage.codebase.id);
      this.#assertManifestMatchesStage(stage, manifest);

      if ('expectedActiveGeneration' in options) {
        const activeGeneration = (await this.#readActive(stage.codebase.id))?.manifest.generation ?? null;
        if (activeGeneration !== options.expectedActiveGeneration) {
          throw new CodeSearchError(
            'STALE_INDEX_BUILD',
            'The active index changed while this generation was building; stale activation was refused.'
          );
        }
      }
      let registry: RegistryFile;
      try {
        registry = await this.#readRegistryFile();
      } catch (error) {
        this.#logger.warn('Corrupt registry will be rebuilt from authoritative pointers during activation.', {
          codebaseId: stage.codebase.id,
          error: error instanceof Error ? error.message : 'registry validation failed'
        });
        registry = await this.#registryFromPointers();
      }
      options.signal?.throwIfAborted();
      await this.#buildIndexesAndValidate(stageDirectory, stage, manifest);
      options.signal?.throwIfAborted();
      const stageManifest = join(stageDirectory, 'manifest.json');
      await writeJsonAtomic(stageManifest, manifest);
      const manifestContent = await readFile(stageManifest, 'utf8');
      const manifestHash = sha256(manifestContent);

      options.signal?.throwIfAborted();
      await mkdir(dirname(finalDirectory), { recursive: true });
      await rename(stageDirectory, finalDirectory);
      const finalManifest = this.#paths.manifest(stage.codebase.id, stage.generation);
      const pointer: CurrentGenerationPointer = {
        schemaVersion: INDEX_SCHEMA_VERSION,
        codebaseId: stage.codebase.id,
        generation: stage.generation,
        manifestPath: relative(this.#paths.codebase(stage.codebase.id), finalManifest).replaceAll('\\', '/'),
        manifestSha256: manifestHash,
        activatedAt
      };
      await writeJsonAtomic(this.#paths.current(stage.codebase.id), pointer);
      registry.codebases[stage.codebase.id] = {
        codebase: stage.codebase,
        activeGeneration: stage.generation,
        manifestPath: relative(this.#paths.root, finalManifest).replaceAll('\\', '/'),
        updatedAt: activatedAt
      };
      try {
        await writeJsonAtomic(this.#paths.registry, registry);
      } catch (error) {
        // current.json is the activation boundary. The registry is an
        // accelerator and getRegistry() reconstructs it from pointers, so a
        // registry write failure must not report a committed generation as
        // failed or cause callers to retry incompatible work.
        this.#logger.warn('Generation activated but registry refresh failed; recovery will use current pointers.', {
          codebaseId: stage.codebase.id,
          error: error instanceof Error ? error.message : String(error)
        });
      }
      this.#logger.info('Activated index generation.', {
        codebaseId: stage.codebase.id,
        generation: stage.generation,
        chunks: manifest.chunkCount
      });
      return manifest;
    });
  }

  public async discardGeneration(stage: StagedGeneration): Promise<boolean> {
    return this.#writerLock.run(async () => {
      const stageDirectory = this.#paths.stage(stage.codebase.id, stage.generation, stage.stageToken);
      if (!(await exists(stageDirectory))) return false;
      await this.#validateStage(stage);
      await rm(stageDirectory, { recursive: true, force: false });
      return true;
    });
  }

  public async getActiveManifest(codebaseId: string): Promise<IndexManifest | null> {
    const loaded = await this.#readActive(codebaseId);
    return loaded?.manifest ?? null;
  }

  public async lexicalSearch(
    codebaseId: string,
    query: string,
    options: StorageSearchOptions = {}
  ): Promise<LexicalSearchHit[]> {
    const active = await this.#readActive(codebaseId);
    if (active === null || active.manifest.chunkCount === 0) return [];
    const connection = await connect(this.#paths.databaseIn(active.generationDirectory));
    let table: Table | undefined;
    try {
      table = await connection.openTable(active.manifest.lexicalTable);
      let builder = table
        .query()
        .fullTextSearch(new MatchQuery(ensureQuery(query), 'searchText', { operator: Operator.Or }))
        .select([...CHUNK_COLUMNS, '_score'])
        .limit(ensureLimit(options.limit));
      const predicate = filterPredicate(options);
      if (predicate !== undefined) builder = builder.where(predicate);
      const rows = await builder.toArray();
      return rows.map(row => ({ chunk: rowToChunk(row), score: scoreFromRow(row) }));
    } finally {
      table?.close();
      connection.close();
    }
  }

  public async symbolSearch(
    codebaseId: string,
    symbol: string,
    options: StorageSearchOptions = {}
  ): Promise<LexicalSearchHit[]> {
    const active = await this.#readActive(codebaseId);
    if (active === null || active.manifest.chunkCount === 0) return [];
    const requested = ensureQuery(symbol).toLocaleLowerCase('en-US');
    const symbolPredicate = `(lower(symbol) = ${sqlLiteral(requested)} OR lower(qualifiedSymbol) = ${sqlLiteral(requested)})`;
    const optional = filterPredicate(options);
    const predicate = optional === undefined ? symbolPredicate : `${symbolPredicate} AND ${optional}`;
    const connection = await connect(this.#paths.databaseIn(active.generationDirectory));
    let table: Table | undefined;
    try {
      table = await connection.openTable(active.manifest.lexicalTable);
      const rows = await table
        .query()
        .where(predicate)
        .select([...CHUNK_COLUMNS])
        .limit(ensureLimit(options.limit))
        .toArray();
      return rows
        .map(rowToChunk)
        .map(chunk => ({
          chunk,
          score: chunk.qualifiedSymbol.toLocaleLowerCase('en-US') === requested ? 1 : 0.95
        }))
        .sort((left, right) => right.score - left.score || left.chunk.id.localeCompare(right.chunk.id));
    } finally {
      table?.close();
      connection.close();
    }
  }

  public async symbolCandidates(
    codebaseId: string,
    options: StorageSearchOptions = {}
  ): Promise<CodeChunk[]> {
    const active = await this.#readActive(codebaseId);
    if (active === null || active.manifest.chunkCount === 0) return [];
    const optional = filterPredicate(options);
    const predicate = optional === undefined ? "symbol <> ''" : "symbol <> '' AND " + optional;
    const connection = await connect(this.#paths.databaseIn(active.generationDirectory));
    let table: Table | undefined;
    try {
      table = await connection.openTable(active.manifest.lexicalTable);
      const rows = await table
        .query()
        .where(predicate)
        .select([...CHUNK_COLUMNS])
        .limit(ensureLimit(options.limit))
        .toArray();
      return chunksFromRows(rows);
    } finally {
      table?.close();
      connection.close();
    }
  }

  public async vectorSearch(
    codebaseId: string,
    fingerprint: EmbeddingFingerprint,
    queryVector: readonly number[],
    options: StorageSearchOptions = {}
  ): Promise<VectorSearchHit[]> {
    const active = await this.#readActive(codebaseId);
    if (active === null) return [];
    assertValidEmbeddingFingerprint(fingerprint);
    const fingerprintId = embeddingFingerprintId(fingerprint);
    const vectorManifest = active.manifest.vectors[fingerprintId];
    if (vectorManifest === undefined) {
      throw new CodeSearchError('VECTOR_INDEX_UNAVAILABLE', 'No active vector table has the requested fingerprint.');
    }
    assertFingerprintCompatibility(fingerprintId, vectorManifest.fingerprint, fingerprint);
    this.#assertVector(queryVector, fingerprint.dimension);
    if (vectorManifest.chunkCount === 0) return [];

    const connection = await connect(this.#paths.databaseIn(active.generationDirectory));
    let table: Table | undefined;
    try {
      table = await connection.openTable(vectorManifest.tableName);
      let builder = table
        .vectorSearch(Float32Array.from(queryVector))
        .column('vector')
        .distanceType('cosine')
        .select([...CHUNK_COLUMNS, '_distance'])
        .limit(ensureLimit(options.limit));
      const predicate = filterPredicate(options);
      if (predicate !== undefined) builder = builder.where(predicate);
      const rows = await builder.toArray();
      return rows.map(row => {
        const distance = distanceFromRow(row);
        return {
          chunk: rowToChunk(row),
          distance,
          score: 1 - distance,
          fingerprintId
        };
      });
    } finally {
      table?.close();
      connection.close();
    }
  }

  public async gitHistorySearch(
    codebaseId: string,
    query: string,
    options: { limit?: number } = {}
  ): Promise<GitSearchHit[]> {
    const active = await this.#readActive(codebaseId);
    if (active === null || !active.manifest.git.enabled || active.manifest.git.commitCount === 0) return [];
    const connection = await connect(this.#paths.databaseIn(active.generationDirectory));
    let table: Table | undefined;
    try {
      table = await connection.openTable(active.manifest.git.tableName);
      const rows = await table
        .query()
        .fullTextSearch(new MatchQuery(ensureQuery(query), 'searchText', { operator: Operator.Or }))
        .select([...GIT_COLUMNS, '_score'])
        .limit(ensureLimit(options.limit))
        .toArray();
      return rows.map(row => ({ record: rowToGitHistory(row), score: scoreFromRow(row) }));
    } finally {
      table?.close();
      connection.close();
    }
  }

  public async readAllGitHistory(codebaseId: string): Promise<GitHistoryRecord[]> {
    const active = await this.#readActive(codebaseId);
    if (active === null || !active.manifest.git.enabled) return [];
    const connection = await connect(this.#paths.databaseIn(active.generationDirectory));
    let table: Table | undefined;
    try {
      table = await connection.openTable(active.manifest.git.tableName);
      return (await table.query().select([...GIT_COLUMNS]).toArray()).map(rowToGitHistory);
    } finally {
      table?.close();
      connection.close();
    }
  }

  public async getChunks(codebaseId: string, chunkIds: readonly string[]): Promise<CodeChunk[]> {
    if (chunkIds.length === 0) return [];
    const active = await this.#readActive(codebaseId);
    if (active === null) return [];
    const connection = await connect(this.#paths.databaseIn(active.generationDirectory));
    let table: Table | undefined;
    try {
      table = await connection.openTable(active.manifest.lexicalTable);
      const output: CodeChunk[] = [];
      for (const batch of this.#batches([...new Set(chunkIds)])) {
        const rows = await table
          .query()
          .where(`id IN (${batch.map(sqlLiteral).join(', ')})`)
          .select([...CHUNK_COLUMNS])
          .toArray();
        output.push(...chunksFromRows(rows));
      }
      const rank = new Map(chunkIds.map((id, index) => [id, index]));
      return output.sort((left, right) => (rank.get(left.id) ?? 0) - (rank.get(right.id) ?? 0));
    } finally {
      table?.close();
      connection.close();
    }
  }

  public async readAllChunks(codebaseId: string): Promise<CodeChunk[]> {
    const active = await this.#readActive(codebaseId);
    if (active === null) return [];
    const connection = await connect(this.#paths.databaseIn(active.generationDirectory));
    let table: Table | undefined;
    try {
      table = await connection.openTable(active.manifest.lexicalTable);
      return chunksFromRows(await table.query().select([...CHUNK_COLUMNS]).toArray());
    } finally {
      table?.close();
      connection.close();
    }
  }

  public async readAllVectors(
    codebaseId: string,
    fingerprint: EmbeddingFingerprint
  ): Promise<VectorRecord[]> {
    const active = await this.#readActive(codebaseId);
    if (active === null) return [];
    const fingerprintId = embeddingFingerprintId(fingerprint);
    const vectorManifest = active.manifest.vectors[fingerprintId];
    if (vectorManifest === undefined) return [];
    assertFingerprintCompatibility(fingerprintId, vectorManifest.fingerprint, fingerprint);
    const connection = await connect(this.#paths.databaseIn(active.generationDirectory));
    let table: Table | undefined;
    try {
      table = await connection.openTable(vectorManifest.tableName);
      const rows = await table.query().select([...CHUNK_COLUMNS, 'vector']).toArray();
      return rows.map(row => ({
        chunk: rowToChunk(row),
        vector: vectorValues((row as Record<string, unknown>).vector)
      }));
    } finally {
      table?.close();
      connection.close();
    }
  }


  public async recordLastFailure(codebaseId: string, lastFailure: string): Promise<void> {
    assertStorageComponent(codebaseId, 'Codebase ID');
    if (lastFailure.length > 2_000 || lastFailure.includes('\0')) {
      throw new CodeSearchError('INVALID_STATUS_METADATA', 'Last failure metadata exceeds its safe bound.');
    }
    await mkdir(this.#paths.codebase(codebaseId), { recursive: true });
    await writeJsonAtomic(this.#paths.statusMetadata(codebaseId), { schemaVersion: 1, lastFailure });
  }

  async #readLastFailure(codebaseId: string): Promise<string> {
    assertStorageComponent(codebaseId, 'Codebase ID');
    try {
      const content = await readFile(this.#paths.statusMetadata(codebaseId), 'utf8');
      const value = JSON.parse(content) as unknown;
      if (
        value === null || typeof value !== 'object'
        || typeof (value as Record<string, unknown>).lastFailure !== 'string'
      ) return '';
      const lastFailure = (value as Record<string, unknown>).lastFailure as string;
      return lastFailure.length <= 2_000 ? lastFailure : '';
    } catch (error) {
      if (isErrno(error, 'ENOENT') || error instanceof SyntaxError) return '';
      throw error;
    }
  }
  public async status(codebaseId: string): Promise<StorageStatus> {
    const active = await this.#readActive(codebaseId);
    const lastFailure = await this.#readLastFailure(codebaseId);
    const generations = await this.#directoryNames(this.#paths.generations(codebaseId));
    const staging = await this.#directoryNames(this.#paths.staging(codebaseId));
    if (active === null) {
      return {
        codebaseId,
        activeGeneration: '',
        manifest: null,
        lexicalRows: 0,
        lexicalIndexReady: false,
        vectorTables: [],
        gitRows: 0,
        lastFailure,
        staleGenerations: generations.length,
        stagingGenerations: staging.length
      };
    }
    const connection = await connect(this.#paths.databaseIn(active.generationDirectory));
    try {
      const lexical = await connection.openTable(active.manifest.lexicalTable);
      let lexicalRows: number;
      let lexicalIndexReady: boolean;
      try {
        lexicalRows = await lexical.countRows();
        const indexes = await lexical.listIndices();
        lexicalIndexReady = lexicalRows === 0 || indexes.some(index => index.name === FTS_INDEX_NAME);
      } finally {
        lexical.close();
      }
      const vectorTables: VectorTableStatus[] = [];
      for (const [fingerprintId, vectorManifest] of Object.entries(active.manifest.vectors)) {
        const table = await connection.openTable(vectorManifest.tableName);
        try {
          const rowCount = await table.countRows();
          const indexes = await table.listIndices();
          const index = indexes.find(value => value.name === VECTOR_INDEX_NAME);
          vectorTables.push({
            fingerprintId,
            tableName: vectorManifest.tableName,
            rowCount,
            indexedRows: index?.numIndexedRows ?? rowCount,
            unindexedRows: index?.numUnindexedRows ?? 0,
            indexType: index?.indexType ?? 'EXACT_SCAN'
          });
        } finally {
          table.close();
        }
      }
      let gitRows = 0;
      if (active.manifest.git.enabled) {
        const git = await connection.openTable(active.manifest.git.tableName);
        try {
          gitRows = await git.countRows();
        } finally {
          git.close();
        }
      }
      return {
        codebaseId,
        activeGeneration: active.manifest.generation,
        manifest: active.manifest,
        lexicalRows,
        lexicalIndexReady,
        vectorTables,
        gitRows,
        lastFailure,
        staleGenerations: generations.filter(
          value =>
            resolve(join(this.#paths.generations(codebaseId), value)) !==
            resolve(this.#paths.generation(codebaseId, active.manifest.generation))
        ).length,
        stagingGenerations: staging.length
      };
    } finally {
      connection.close();
    }
  }

  public async cleanup(
    codebaseId: string,
    options: { keepGenerations?: number; stagingMaxAgeMs?: number } = {}
  ): Promise<CleanupResult> {
    return this.#writerLock.run(async () => {
      const keep = options.keepGenerations ?? this.#keepGenerations;
      const stagingMaxAgeMs = options.stagingMaxAgeMs ?? 86_400_000;
      if (!Number.isSafeInteger(keep) || keep < 1 || !Number.isSafeInteger(stagingMaxAgeMs) || stagingMaxAgeMs < 0) {
        throw new CodeSearchError('INVALID_CLEANUP_OPTIONS', 'Cleanup retention values are invalid.');
      }
      const active = await this.#readActive(codebaseId);
      const generationKeys = await this.#directoryNames(this.#paths.generations(codebaseId));
      const ranked: Array<{ key: string; name: string; path: string; modifiedAt: number }> = [];
      for (const key of generationKeys) {
        const candidate = join(this.#paths.generations(codebaseId), key);
        assertDescendant(this.#paths.generations(codebaseId), candidate);
        const info = await lstat(candidate);
        if (!info.isDirectory() || info.isSymbolicLink()) continue;
        let name = key;
        try {
          const manifest = validateManifest(
            JSON.parse(await readFile(join(candidate, 'manifest.json'), 'utf8')) as unknown,
            codebaseId
          );
          if (resolve(this.#paths.generation(codebaseId, manifest.generation)) !== resolve(candidate)) continue;
          name = manifest.generation;
        } catch {
          // An unreadable inactive generation remains eligible for bounded cleanup.
        }
        ranked.push({ key, name, path: candidate, modifiedAt: info.mtimeMs });
      }
      ranked.sort((left, right) => right.modifiedAt - left.modifiedAt || right.key.localeCompare(left.key));
      const retained = new Set(ranked.slice(0, keep).map(value => value.key));
      if (active !== null) {
        const activePath = this.#paths.generation(codebaseId, active.manifest.generation);
        const activeEntry = ranked.find(value => resolve(value.path) === resolve(activePath));
        if (activeEntry !== undefined) retained.add(activeEntry.key);
      }
      const removedGenerations: string[] = [];
      for (const item of ranked) {
        if (retained.has(item.key)) continue;
        assertDescendant(this.#paths.generations(codebaseId), item.path);
        await rm(item.path, { recursive: true, force: false });
        removedGenerations.push(item.name);
      }

      const removedStagingDirectories: string[] = [];
      const now = Date.now();
      for (const name of await this.#directoryNames(this.#paths.staging(codebaseId))) {
        const candidate = join(this.#paths.staging(codebaseId), name);
        assertDescendant(this.#paths.staging(codebaseId), candidate);
        const info = await lstat(candidate);
        if (!info.isDirectory() || info.isSymbolicLink() || now - info.mtimeMs < stagingMaxAgeMs) continue;
        await rm(candidate, { recursive: true, force: false });
        removedStagingDirectories.push(name);
      }
      return {
        removedGenerations,
        removedStagingDirectories,
        retainedGenerations: ranked.filter(value => retained.has(value.key)).map(value => value.name)
      };
    });
  }

  public async deleteCodebase(codebaseId: string): Promise<boolean> {
    assertStorageComponent(codebaseId, 'Codebase ID');
    return this.#writerLock.run(async () => {
      const target = this.#paths.codebase(codebaseId);
      assertDescendant(this.#paths.codebases, target);
      if (!(await exists(target))) {
        await writeJsonAtomic(this.#paths.registry, await this.#registryFromPointers());
        return false;
      }
      await rm(target, { recursive: true, force: false });
      await writeJsonAtomic(this.#paths.registry, await this.#registryFromPointers());
      this.#logger.warn('Deleted all index generations for a codebase.', { codebaseId });
      return true;
    });
  }

  async #deleteChunkRows(stage: StagedGeneration, column: 'id' | 'pathKey', values: readonly string[]): Promise<number> {
    if (values.length === 0) return 0;
    return this.#writerLock.run(async () => {
      const stageDirectory = await this.#validateStage(stage);
      return this.#withStageDatabase(stageDirectory, async connection => {
        const lexical = await connection.openTable(stage.lexicalTable);
        let deleted: number;
        try {
          deleted = await this.#deleteValues(lexical, column, values);
        } finally {
          lexical.close();
        }
        for (const vectorTable of Object.values(stage.vectorTables)) {
          const table = await connection.openTable(vectorTable.tableName);
          try {
            await this.#deleteValues(table, column, values);
          } finally {
            table.close();
          }
        }
        return deleted;
      });
    });
  }

  async #deleteValues(table: Table, column: string, values: readonly string[]): Promise<number> {
    let deleted = 0;
    for (const batch of this.#batches([...new Set(values)])) {
      if (batch.length === 0) continue;
      const result = await table.delete(`${column} IN (${batch.map(sqlLiteral).join(', ')})`);
      deleted += result.numDeletedRows;
    }
    return deleted;
  }

  async #createEmptyTable(connection: Connection, tableName: string, schema: Schema): Promise<Table> {
    return connection.createTable({
      name: tableName,
      data: makeArrowTable([], { schema }),
      mode: 'create'
    });
  }

  async #addRows(table: Table, rows: Record<string, unknown>[], schema: Schema): Promise<void> {
    for (const batch of this.#batches(rows)) {
      await table.add(makeArrowTable(batch, { schema }));
    }
  }

  async #mergeRows(table: Table, rows: Record<string, unknown>[], schema: Schema): Promise<void> {
    for (const batch of this.#batches(rows)) {
      await table
        .mergeInsert('id')
        .whenMatchedUpdateAll()
        .whenNotMatchedInsertAll()
        .execute(makeArrowTable(batch, { schema }));
    }
  }

  #batches<T>(values: readonly T[]): T[][] {
    const output: T[][] = [];
    for (let start = 0; start < values.length; start += this.#batchSize) {
      output.push(values.slice(start, start + this.#batchSize));
    }
    return output;
  }

  #assertVectorRecords(
    records: readonly VectorRecord[],
    fingerprint: EmbeddingFingerprint,
    codebaseId: string
  ): void {
    assertUniqueIds(records, record => record.chunk.id, 'Vector batch');
    for (const record of records) {
      assertChunk(record.chunk, codebaseId);
      this.#assertVector(record.vector, fingerprint.dimension);
    }
  }

  #assertVector(vector: readonly number[], dimension: number): void {
    if (vector.length !== dimension) {
      throw new CodeSearchError('VECTOR_DIMENSION_MISMATCH', 'Vector dimension does not match its fingerprint.');
    }
    if (vector.some(value => !Number.isFinite(value))) {
      throw new CodeSearchError('INVALID_VECTOR', 'Vector contains a non-finite value.');
    }
  }

  async #validateStage(stage: StagedGeneration): Promise<string> {
    assertStorageComponent(stage.codebase.id, 'Codebase ID');
    assertStorageComponent(stage.generation, 'Generation');
    assertStorageComponent(stage.stageToken, 'Stage token');
    assertTableName(stage.lexicalTable);
    const stageDirectory = this.#paths.stage(stage.codebase.id, stage.generation, stage.stageToken);
    const metadataPath = join(stageDirectory, 'stage.json');
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(metadataPath, 'utf8')) as unknown;
    } catch (error) {
      if (isErrno(error, 'ENOENT')) {
        throw new CodeSearchError('STAGE_NOT_FOUND', 'Staged generation no longer exists.');
      }
      throw new CodeSearchError('STAGE_INVALID', 'Staged generation metadata is unreadable.', { cause: error });
    }
    const record = parsed as { schemaVersion?: unknown; handle?: unknown };
    if (record.schemaVersion !== INDEX_SCHEMA_VERSION || canonicalJson(record.handle) !== canonicalJson(stage)) {
      throw new CodeSearchError('STAGE_INVALID', 'Staged generation handle does not match its persisted metadata.');
    }
    return stageDirectory;
  }

  async #withStageDatabase<T>(stageDirectory: string, operation: (connection: Connection) => Promise<T>): Promise<T> {
    const connection = await connect(this.#paths.databaseIn(stageDirectory));
    try {
      return await operation(connection);
    } finally {
      connection.close();
    }
  }

  #assertManifestMatchesStage(stage: StagedGeneration, manifest: IndexManifest): void {
    if (manifest.generation !== stage.generation || manifest.lexicalTable !== stage.lexicalTable) {
      throw new CodeSearchError('MANIFEST_STAGE_MISMATCH', 'Manifest table or generation does not match its stage.');
    }
    if (manifest.fileCount !== Object.keys(manifest.files).length) {
      throw new CodeSearchError('MANIFEST_COUNT_MISMATCH', 'Manifest file count is inconsistent.');
    }
    const stageFingerprintIds = Object.keys(stage.vectorTables).sort();
    const manifestFingerprintIds = Object.keys(manifest.vectors).sort();
    if (canonicalJson(stageFingerprintIds) !== canonicalJson(manifestFingerprintIds)) {
      throw new CodeSearchError('MANIFEST_STAGE_MISMATCH', 'Manifest vector tables do not match the stage.');
    }
    for (const fingerprintId of stageFingerprintIds) {
      const staged = stage.vectorTables[fingerprintId];
      const persisted = manifest.vectors[fingerprintId];
      if (
        staged === undefined ||
        persisted === undefined ||
        staged.tableName !== persisted.tableName ||
        !embeddingFingerprintsEqual(staged.fingerprint, persisted.fingerprint)
      ) {
        throw new CodeSearchError('MANIFEST_STAGE_MISMATCH', 'Manifest vector fingerprint metadata is inconsistent.');
      }
    }
    if (
      manifest.git.enabled !== stage.gitEnabled ||
      manifest.git.tableName !== stage.gitTable
    ) {
      throw new CodeSearchError('MANIFEST_STAGE_MISMATCH', 'Manifest Git table does not match the stage.');
    }
  }

  async #buildIndexesAndValidate(
    stageDirectory: string,
    stage: StagedGeneration,
    manifest: IndexManifest
  ): Promise<void> {
    await this.#withStageDatabase(stageDirectory, async connection => {
      const tableNames = await connection.tableNames();
      const expectedTables = [
        stage.lexicalTable,
        ...Object.values(stage.vectorTables).map(value => value.tableName),
        ...(stage.gitEnabled ? [stage.gitTable] : [])
      ];
      for (const expected of expectedTables) {
        if (!tableNames.includes(expected)) {
          throw new CodeSearchError('STORAGE_VALIDATION_FAILED', 'A staged LanceDB table is missing.');
        }
      }

      const lexical = await connection.openTable(stage.lexicalTable);
      let lexicalRows: unknown[];
      try {
        const count = await lexical.countRows();
        if (count !== manifest.chunkCount) {
          throw new CodeSearchError('MANIFEST_COUNT_MISMATCH', 'Manifest chunk count does not match LanceDB.');
        }
        lexicalRows = await lexical.query().select(['id', 'contentHash', 'pathKey']).toArray();
        const lexicalIds = new Set(lexicalRows.map(row => String((row as Record<string, unknown>).id)));
        if (lexicalIds.size !== count) {
          throw new CodeSearchError('STORAGE_VALIDATION_FAILED', 'Lexical table contains duplicate chunk IDs.');
        }
        const chunkPaths = new Map(
          lexicalRows.map(row => {
            const record = row as Record<string, unknown>;
            return [String(record.id), String(record.pathKey)] as const;
          })
        );
        for (const [fileKey, file] of Object.entries(manifest.files)) {
          if (file.pathKey !== fileKey || file.chunkIds.some(id => chunkPaths.get(id) !== file.pathKey)) {
            throw new CodeSearchError(
              'MANIFEST_COUNT_MISMATCH',
              'File manifest paths or chunk ownership do not match storage rows.'
            );
          }
        }
        const fileChunkIds = new Set(Object.values(manifest.files).flatMap(file => file.chunkIds));
        if (fileChunkIds.size !== count || [...fileChunkIds].some(id => !lexicalIds.has(id))) {
          throw new CodeSearchError('MANIFEST_COUNT_MISMATCH', 'File manifest chunk IDs do not match storage rows.');
        }
        if (count > 0) {
          await lexical.createIndex('searchText', {
            config: Index.fts({
              baseTokenizer: 'simple',
              lowercase: true,
              stem: false,
              removeStopWords: false,
              withPosition: true,
              maxTokenLength: 128
            }),
            replace: true,
            waitTimeoutSeconds: 300,
            name: FTS_INDEX_NAME
          });
          const indexes = await lexical.listIndices();
          if (!indexes.some(index => index.name === FTS_INDEX_NAME && index.columns.includes('searchText'))) {
            throw new CodeSearchError('STORAGE_VALIDATION_FAILED', 'Lexical full-text index was not created.');
          }
        }
      } finally {
        lexical.close();
      }

      const contentHashes = new Map(
        lexicalRows.map(row => {
          const record = row as Record<string, unknown>;
          return [String(record.id), String(record.contentHash)] as const;
        })
      );
      for (const [fingerprintId, vectorManifest] of Object.entries(manifest.vectors)) {
        const table = await connection.openTable(vectorManifest.tableName);
        try {
          const count = await table.countRows();
          if (count !== vectorManifest.chunkCount || count !== manifest.chunkCount) {
            throw new CodeSearchError('MANIFEST_COUNT_MISMATCH', 'Vector row count does not match its manifest.');
          }
          const rows = await table.query().select(['id', 'contentHash', 'embeddingFingerprint']).toArray();
          const seen = new Set<string>();
          for (const rowValue of rows) {
            const row = rowValue as Record<string, unknown>;
            const id = String(row.id);
            if (
              seen.has(id) ||
              row.embeddingFingerprint !== fingerprintId ||
              contentHashes.get(id) !== row.contentHash
            ) {
              throw new CodeSearchError(
                'STORAGE_VALIDATION_FAILED',
                'Vector rows are duplicated, stale, orphaned, or fingerprint-incompatible.'
              );
            }
            seen.add(id);
          }
          if (count >= this.#vectorIndexThreshold) {
            await table.createIndex('vector', {
              config: Index.ivfFlat({
                distanceType: 'cosine',
                // Keep roughly the Lance training sample size (256 rows) per
                // partition so small/medium repositories do not over-partition.
                numPartitions: Math.max(1, Math.floor(count / 256))
              }),
              replace: true,
              waitTimeoutSeconds: 600,
              name: VECTOR_INDEX_NAME
            });
            const indexes = await table.listIndices();
            if (!indexes.some(index => index.name === VECTOR_INDEX_NAME && index.columns.includes('vector'))) {
              throw new CodeSearchError('STORAGE_VALIDATION_FAILED', 'Vector index was not created.');
            }
          }
        } finally {
          table.close();
        }
      }

      if (stage.gitEnabled) {
        const git = await connection.openTable(stage.gitTable);
        try {
          const count = await git.countRows();
          if (count !== manifest.git.commitCount) {
            throw new CodeSearchError('MANIFEST_COUNT_MISMATCH', 'Git history row count does not match its manifest.');
          }
          if (count > 0) {
            await git.createIndex('searchText', {
              config: Index.fts({
                baseTokenizer: 'simple',
                lowercase: true,
                stem: false,
                removeStopWords: false,
                withPosition: true,
                maxTokenLength: 128
              }),
              replace: true,
              waitTimeoutSeconds: 300,
              name: GIT_FTS_INDEX_NAME
            });
            const indexes = await git.listIndices();
            if (!indexes.some(index => index.name === GIT_FTS_INDEX_NAME)) {
              throw new CodeSearchError('STORAGE_VALIDATION_FAILED', 'Git full-text index was not created.');
            }
          }
        } finally {
          git.close();
        }
      } else if (manifest.git.commitCount !== 0) {
        throw new CodeSearchError('MANIFEST_COUNT_MISMATCH', 'Disabled Git index must contain zero commits.');
      }
    });
  }

  async #readActive(codebaseId: string): Promise<{
    manifest: IndexManifest;
    pointer: CurrentGenerationPointer;
    generationDirectory: string;
  } | null> {
    assertStorageComponent(codebaseId, 'Codebase ID');
    let pointerText: string;
    try {
      pointerText = await readFile(this.#paths.current(codebaseId), 'utf8');
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return null;
      throw error;
    }
    let pointerValue: unknown;
    try {
      pointerValue = JSON.parse(pointerText) as unknown;
    } catch (error) {
      throw new CodeSearchError('STORAGE_CORRUPT', 'Current generation pointer is invalid JSON.', { cause: error });
    }
    const pointer = validateCurrentPointer(pointerValue, codebaseId);
    assertStorageComponent(pointer.generation, 'Generation');
    const generationDirectory = this.#paths.generation(codebaseId, pointer.generation);
    const manifestPath = resolve(this.#paths.codebase(codebaseId), pointer.manifestPath);
    assertDescendant(this.#paths.codebase(codebaseId), manifestPath);
    if (resolve(manifestPath) !== resolve(this.#paths.manifest(codebaseId, pointer.generation))) {
      throw new CodeSearchError('STORAGE_CORRUPT', 'Current pointer references an unexpected manifest path.');
    }
    const manifestText = await readFile(manifestPath, 'utf8');
    if (sha256(manifestText) !== pointer.manifestSha256) {
      throw new CodeSearchError('STORAGE_CORRUPT', 'Active manifest hash does not match the current pointer.');
    }
    let manifestValue: unknown;
    try {
      manifestValue = JSON.parse(manifestText) as unknown;
    } catch (error) {
      throw new CodeSearchError('STORAGE_CORRUPT', 'Active index manifest is invalid JSON.', { cause: error });
    }
    const manifest = validateManifest(manifestValue, codebaseId);
    if (manifest.generation !== pointer.generation) {
      throw new CodeSearchError('STORAGE_CORRUPT', 'Active manifest generation does not match its pointer.');
    }
    return { manifest, pointer, generationDirectory };
  }

  async #readRegistryFile(): Promise<RegistryFile> {
    let content: string;
    try {
      content = await readFile(this.#paths.registry, 'utf8');
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return emptyRegistry();
      throw error;
    }
    try {
      return validateRegistry(JSON.parse(content) as unknown);
    } catch (error) {
      if (error instanceof CodeSearchError) throw error;
      throw new CodeSearchError('STORAGE_CORRUPT', 'Storage registry is invalid JSON.', { cause: error });
    }
  }

  async #registryFromPointers(): Promise<RegistryFile> {
    const registry = emptyRegistry();
    for (const directoryKey of await this.#directoryNames(this.#paths.codebases)) {
      try {
        const directory = join(this.#paths.codebases, directoryKey);
        assertDescendant(this.#paths.codebases, directory);
        const pointerValue = JSON.parse(await readFile(join(directory, 'current.json'), 'utf8')) as unknown;
        if (pointerValue === null || typeof pointerValue !== 'object' || Array.isArray(pointerValue)) continue;
        const candidateId = (pointerValue as Record<string, unknown>).codebaseId;
        if (typeof candidateId !== 'string') continue;
        const codebaseId = assertStorageComponent(candidateId, 'Codebase ID');
        if (resolve(this.#paths.codebase(codebaseId)) !== resolve(directory)) continue;
        const active = await this.#readActive(codebaseId);
        if (active === null) continue;
        registry.codebases[codebaseId] = {
          codebase: active.manifest.codebase,
          activeGeneration: active.manifest.generation,
          manifestPath: relative(
            this.#paths.root,
            this.#paths.manifest(codebaseId, active.manifest.generation)
          ).replaceAll('\\', '/'),
          updatedAt: active.pointer.activatedAt
        };
      } catch (error) {
        this.#logger.warn('Skipped invalid codebase pointer while recovering registry.', {
          directoryKey,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
    return registry;
  }

  async #directoryNames(path: string): Promise<string[]> {
    try {
      const entries = await readdir(path, { withFileTypes: true });
      return entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => entry.name).sort();
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    }
  }
}
