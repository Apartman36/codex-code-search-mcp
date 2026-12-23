import { constants, type Stats } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { minimatch } from 'minimatch';
import type { AppConfig } from '../config/config.js';
import { MAX_CODEBASES_PER_QUERY } from '../constants.js';
import { MiniLmEmbeddingProvider } from '../embeddings/minilm-embedding-provider.js';
import { OpenRouterEmbeddingProvider } from '../embeddings/openrouter-embedding-provider.js';
import type { EmbeddingProvider } from '../embeddings/embedding-provider.js';
import type { Logger } from '../logging/logger.js';
import { OpenRouterReranker } from '../reranking/openrouter-reranker.js';
import { applyRerankerScores, reciprocalRankFusion, type FusedChunk, type RankedChunk } from './ranking.js';
import { rankSymbols } from './symbol-search.js';
import { assertInsideRoot, relativePathKey, resolveExistingInsideRoot } from '../security/paths.js';
import {
  embeddingFingerprintId,
  embeddingFingerprintsEqual,
  type LanceGenerationStore,
  type RegistrySnapshot
} from '../storage/index.js';
import type {
  CodeChunk,
  CodebaseIdentity,
  EmbeddingFingerprint,
  GitHistoryRecord,
  IndexManifest,
  RerankMode,
  SearchResult
} from '../types.js';
import { sha256 } from '../utils/hash.js';
import { rethrowIfCancelled } from '../utils/errors.js';

function sameFileIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.isFile() === right.isFile();
}

async function readBoundedFile(
  root: string,
  path: string,
  maximumBytes: number
): Promise<{ content: string; isFile: boolean }> {
  const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;
  const handle = await open(path, flags);
  try {
    const info = await handle.stat();
    const canonicalPath = await realpath(path);
    assertInsideRoot(root, canonicalPath);
    const pathInformation = await stat(canonicalPath);
    if (!sameFileIdentity(info, pathInformation)) {
      throw new Error('File identity changed while get_file opened it.');
    }

    if (!info.isFile()) return { content: '', isFile: false };
    if (info.size > maximumBytes) {
      throw new Error('Current file exceeds the configured safe file-size limit. Reindex or raise the limit deliberately.');
    }
    const buffers: Buffer[] = [];
    let total = 0;
    while (total <= maximumBytes) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maximumBytes - total + 1));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maximumBytes) {
        throw new Error('Current file grew beyond the configured safe file-size limit while it was being read.');
      }
      buffers.push(buffer.subarray(0, bytesRead));
    }
    const finalCanonicalPath = await realpath(path);
    assertInsideRoot(root, finalCanonicalPath);
    const finalInformation = await stat(finalCanonicalPath);
    if (!sameFileIdentity(info, finalInformation)) {
      throw new Error('File identity changed while get_file read it.');
    }

    return { content: Buffer.concat(buffers, total).toString('utf8'), isFile: true };
  } finally {
    await handle.close();
  }
}


export interface SearchCodeInput {
  query: string;
  codebase?: string;
  limit?: number;
  pathFilter?: string;
  language?: string;
  includeTests?: boolean;
  includeContent?: boolean;
  rerank?: RerankMode;
  allowRemoteTransmission?: boolean;
  signal?: AbortSignal;
}

export interface SearchCodeResult {
  results: Array<SearchResult & { content?: string }>;
  degraded: boolean;
  diagnostic: string[];
  searchedCodebases: string[];
  reranker: string;
}

export interface SearchSymbolInput {
  query: string;
  codebase?: string;
  limit?: number;
  pathFilter?: string;
  language?: string;
  includeTests?: boolean;
  signal?: AbortSignal;
}

export interface SearchGitInput {
  query: string;
  codebase?: string;
  limit?: number;
  pathFilter?: string;
  dateFrom?: string;
  dateTo?: string;
  author?: string;
  commitType?: string;
  signal?: AbortSignal;
}

export interface GitSearchResult extends GitHistoryRecord {
  codebase: string;
  lexicalScore: number;
  semanticScore: null;
  retrieval: 'lexical';
}

export interface FileReadResult {
  codebase: string;
  relativePath: string;
  startLine: number;
  endLine: number;
  content: string;
  stale: boolean;
  indexedFileHash: string;
  currentFileHash: string;
}

function matchesDateBounds(committedAt: string, dateFrom?: string, dateTo?: string): boolean {
  const commitMs = Date.parse(committedAt);
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/u;
  if (dateFrom !== undefined) {
    const normalizedFrom = dateOnly.test(dateFrom) ? `${dateFrom}T00:00:00.000Z` : dateFrom;
    const fromMs = Date.parse(normalizedFrom);
    if (!Number.isNaN(commitMs) && !Number.isNaN(fromMs)) {
      if (commitMs < fromMs) return false;
    } else if (committedAt < dateFrom) {
      return false;
    }
  }
  if (dateTo !== undefined) {
    const normalizedTo = dateOnly.test(dateTo) ? `${dateTo}T23:59:59.999Z` : dateTo;
    const toMs = Date.parse(normalizedTo);
    if (!Number.isNaN(commitMs) && !Number.isNaN(toMs)) {
      if (commitMs > toMs) return false;
    } else if (committedAt > dateTo) {
      return false;
    }
  }
  return true;
}

function pathMatches(path: string, pattern?: string): boolean {
  return pattern === undefined || minimatch(path, pattern, { dot: true, nocase: process.platform === 'win32' });
}

function pathPrefixFromGlob(pattern: string | undefined): string | undefined {
  if (pattern === undefined) return undefined;
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//u, '');
  const wildcard = [...normalized].findIndex(character => '*?[]{}()!+@'.includes(character));
  const literal = wildcard === -1 ? normalized : normalized.slice(0, wildcard);
  if (literal.length === 0) return undefined;
  if (wildcard === -1) return relativePathKey(literal);
  const slash = literal.lastIndexOf('/');
  if (slash < 0) return undefined;
  const prefix = literal.slice(0, slash + 1);
  return prefix.length === 0 ? undefined : relativePathKey(prefix);
}

function providerForFingerprint(
  fingerprint: EmbeddingFingerprint,
  config: AppConfig,
  allowRemoteTransmission: boolean
): EmbeddingProvider {
  return fingerprint.provider === 'local'
    ? new MiniLmEmbeddingProvider(config)
    : new OpenRouterEmbeddingProvider(config.openRouter, {
        allowSourceTransmission:
          allowRemoteTransmission && config.openRouter.sourceTransmissionDefault === 'allow'
      });
}

export class SearchService {
  readonly #store: LanceGenerationStore;
  readonly #config: AppConfig;
  readonly #logger: Logger;

  constructor(store: LanceGenerationStore, config: AppConfig, logger: Logger) {
    this.#store = store;
    this.#config = config;
    this.#logger = logger;
  }

  async listCodebases(): Promise<RegistrySnapshot> {
    return this.#store.getRegistry();
  }

  async resolveCodebases(selector?: string): Promise<Array<{ codebase: CodebaseIdentity; manifest: IndexManifest }>> {
    const { registry } = await this.#store.getRegistry();
    let entries = Object.values(registry.codebases);
    if (selector !== undefined) {
      const exactId = entries.filter(entry => entry.codebase.id === selector);
      const exactName = entries.filter(entry => entry.codebase.name === selector);
      entries = exactId.length > 0 ? exactId : exactName;
      if (entries.length === 0) throw new Error(`Indexed codebase '${selector}' was not found.`);
      if (entries.length > 1) throw new Error(`Codebase name '${selector}' is ambiguous; use the stable codebase ID.`);
    }
    if (entries.length > MAX_CODEBASES_PER_QUERY) {
      throw new Error(`Query spans more than ${String(MAX_CODEBASES_PER_QUERY)} codebases; select one explicitly.`);
    }
    const resolved: Array<{ codebase: CodebaseIdentity; manifest: IndexManifest }> = [];
    for (const entry of entries) {
      const manifest = await this.#store.getActiveManifest(entry.codebase.id);
      if (manifest !== null) resolved.push({ codebase: entry.codebase, manifest });
    }
    return resolved;
  }

  async searchCode(input: SearchCodeInput, generationRetry = 0): Promise<SearchCodeResult> {
    const query = input.query.trim();
    if (query.length === 0) throw new Error('Search query must not be empty.');
    const limit = Math.max(1, Math.min(50, input.limit ?? this.#config.defaultResultLimit));
    const targets = await this.resolveCodebases(input.codebase);
    const all: Array<SearchResult & { content?: string }> = [];
    const diagnostics: string[] = [];
    let degraded = false;
    let rerankerDiagnostic = 'not requested';
    for (const target of targets) {
      input.signal?.throwIfAborted();
      const result = await this.#searchOne(target.codebase, target.manifest, {
        ...input,
        query,
        limit: Math.max(limit, 20)
      });
      const activeManifest = await this.#store.getActiveManifest(target.codebase.id);
      if (activeManifest === null) throw new Error('Codebase index was removed during search.');
      if (activeManifest.generation !== target.manifest.generation) {
        if (generationRetry >= 2) throw new Error('Active index changed repeatedly during search; retry the query.');
        return this.searchCode(input, generationRetry + 1);
      }

      all.push(...result.results);
      diagnostics.push(...result.diagnostic.map(message => `${target.codebase.name}: ${message}`));
      degraded ||= result.degraded;
      rerankerDiagnostic = result.reranker;
    }
    all.sort(
      (left, right) =>
        (right.rerankerScore ?? right.fusedScore) - (left.rerankerScore ?? left.fusedScore) ||
        left.codebase.localeCompare(right.codebase, 'en') ||
        left.relativePath.localeCompare(right.relativePath, 'en') ||
        left.startLine - right.startLine
    );
    return {
      results: all.slice(0, limit),
      degraded,
      diagnostic: [...new Set(diagnostics)],
      searchedCodebases: targets.map(target => target.codebase.name),
      reranker: rerankerDiagnostic
    };
  }

  async searchSymbol(input: SearchSymbolInput, generationRetry = 0): Promise<SearchCodeResult> {
    const query = input.query.trim();
    if (query.length === 0) throw new Error('Symbol query must not be empty.');
    if (query.length > 256) throw new Error('Symbol query exceeds the 256-character safety limit.');
    const limit = Math.max(1, Math.min(50, input.limit ?? this.#config.defaultResultLimit));
    const targets = await this.resolveCodebases(input.codebase);
    const results: SearchResult[] = [];
    for (const { codebase, manifest } of targets) {
      input.signal?.throwIfAborted();
      const candidateLimit = Math.min(1_000, Math.max(100, limit * 20));
      const pathPrefix = pathPrefixFromGlob(input.pathFilter);
      const filter = {
        limit: candidateLimit,
        includeTests: input.includeTests ?? true,
        ...(input.language === undefined ? {} : { languages: [input.language] }),
        ...(pathPrefix === undefined ? {} : { pathPrefix })
      };
      const [exact, symbolCandidates, referenceHits] = await Promise.all([
        this.#store.symbolSearch(codebase.id, query, filter),
        this.#store.symbolCandidates(codebase.id, filter),
        this.#store.lexicalSearch(codebase.id, query, filter)
      ]);
      input.signal?.throwIfAborted();
      const definitionPool = new Map([...exact.map(hit => hit.chunk), ...symbolCandidates]
        .filter(chunk => pathMatches(chunk.relativePath, input.pathFilter))
        .map(chunk => [chunk.id, chunk]));
      const referenceChunks = referenceHits.map(hit => hit.chunk)
        .filter(chunk => pathMatches(chunk.relativePath, input.pathFilter));
      const ranked = rankSymbols([...definitionPool.values()], query, Math.max(limit * 3, 30));
      const definitionIds = new Set(ranked.map(candidate => candidate.chunk.id));
      const referenceTerms = new Set([
        query,
        ...ranked.filter(candidate => candidate.score >= 4).slice(0, 3).map(candidate => candidate.chunk.symbol)
      ].filter(term => /^[\p{L}_$][\p{L}\p{N}_$]{0,255}$/u.test(term)));
      const referencePatterns = [...referenceTerms].map(term => {
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
        return new RegExp(`(?<![\\p{L}\\p{N}_$])${escaped}(?![\\p{L}\\p{N}_$])`, 'gu');
      });
      const references = referencePatterns.length === 0
        ? []
        : referenceChunks
            .filter(chunk => !definitionIds.has(chunk.id))
            .map(chunk => {
              let occurrences = 0;
              for (const pattern of referencePatterns) {
                pattern.lastIndex = 0;
                occurrences += [...chunk.content.matchAll(pattern)].length;
              }
              return { chunk, score: occurrences === 0 ? 0 : 1 + Math.min(0.5, occurrences * 0.1) };
            })
            .filter(candidate => candidate.score > 0)
            .sort((left, right) =>
              right.score - left.score ||
              left.chunk.pathKey.localeCompare(right.chunk.pathKey, 'en') ||
              left.chunk.startLine - right.chunk.startLine
            );
      const combined = [
        ...ranked.map(candidate => ({ ...candidate, matchKind: 'definition' as const })),
        ...references.map(candidate => ({ ...candidate, matchKind: 'reference' as const }))
      ].slice(0, limit);
      const activeManifest = await this.#store.getActiveManifest(codebase.id);
      if (activeManifest === null) throw new Error('Codebase index was removed during symbol search.');
      if (activeManifest.generation !== manifest.generation) {
        if (generationRetry >= 2) throw new Error('Active index changed repeatedly during symbol search; retry the query.');
        return this.searchSymbol(input, generationRetry + 1);
      }

      for (const candidate of combined) {
        results.push({
          ...this.#toResult(codebase, manifest, candidate.chunk, {
            lexicalScore: null,
            lexicalRank: null,
            vectorScore: null,
            vectorRank: null,
            symbolScore: candidate.score,
            fusedScore: candidate.score,
            rerankerScore: null
          }, 'lexical-only', false),
          symbolMatchKind: candidate.matchKind
        });
      }
    }
    results.sort(
      (left, right) =>
        (right.symbolScore ?? 0) - (left.symbolScore ?? 0) ||
        left.codebase.localeCompare(right.codebase, 'en') ||
        left.relativePath.localeCompare(right.relativePath, 'en') ||
        left.startLine - right.startLine
    );
    return {
      results: results.slice(0, limit),
      degraded: false,
      diagnostic: ['Exact/fuzzy definitions and likely textual references do not depend on embeddings.'],
      searchedCodebases: targets.map(target => target.codebase.name),
      reranker: 'not applicable'
    };
  }

  async searchGitHistory(input: SearchGitInput, generationRetry = 0): Promise<GitSearchResult[]> {
    const targets = await this.resolveCodebases(input.codebase);
    const limit = Math.max(1, Math.min(50, input.limit ?? this.#config.defaultResultLimit));
    const results: GitSearchResult[] = [];
    for (const { codebase, manifest } of targets) {
      input.signal?.throwIfAborted();
      const hits = await this.#store.gitHistorySearch(codebase.id, input.query, { limit: 1_000 });
      input.signal?.throwIfAborted();
      const activeManifest = await this.#store.getActiveManifest(codebase.id);
      if (activeManifest === null) throw new Error('Codebase index was removed during Git history search.');
      if (activeManifest.generation !== manifest.generation) {
        if (generationRetry >= 2) throw new Error('Active index changed repeatedly during Git history search; retry the query.');
        return this.searchGitHistory(input, generationRetry + 1);
      }
      for (const hit of hits) {
        const record = hit.record;
        if (input.pathFilter !== undefined && !record.changedPaths.split('\n').some(path => pathMatches(path, input.pathFilter))) continue;
        if (!matchesDateBounds(record.committedAt, input.dateFrom, input.dateTo)) continue;
        if (input.author !== undefined && !record.authorName.toLocaleLowerCase().includes(input.author.toLocaleLowerCase())) continue;
        if (input.commitType !== undefined && record.commitType !== input.commitType) continue;
        results.push({ ...record, codebase: codebase.name, lexicalScore: hit.score, semanticScore: null, retrieval: 'lexical' });
      }
    }
    results.sort((left, right) => right.lexicalScore - left.lexicalScore || right.committedAt.localeCompare(left.committedAt));
    return results.slice(0, limit);
  }

  async getChunk(chunkId: string, codebase?: string, generationRetry = 0): Promise<CodeChunk> {
    const targets = await this.resolveCodebases(codebase);
    for (const { codebase: identity, manifest } of targets) {
      const [chunk] = await this.#store.getChunks(identity.id, [chunkId]);
      const activeManifest = await this.#store.getActiveManifest(identity.id);
      if (activeManifest === null) throw new Error('Codebase index was removed while reading a chunk.');
      if (activeManifest.generation !== manifest.generation) {
        if (generationRetry >= 2) throw new Error('Active index changed repeatedly while reading a chunk; retry the request.');
        return this.getChunk(chunkId, codebase, generationRetry + 1);
      }
      if (chunk !== undefined) return chunk;
    }
    throw new Error(`Chunk '${chunkId}' was not found in the selected indexes.`);
  }

  async getContext(
    chunkId: string,
    codebase?: string,
    before = 1,
    after = 1,
    generationRetry = 0
  ): Promise<CodeChunk[]> {
    const targets = await this.resolveCodebases(codebase);
    for (const { codebase: identity, manifest } of targets) {
      const [target] = await this.#store.getChunks(identity.id, [chunkId]);
      if (target === undefined) continue;
      const chunkIds = manifest.files[target.pathKey]?.chunkIds ?? [target.id];
      const chunks = (await this.#store.getChunks(identity.id, chunkIds))
        .sort((left, right) => left.startLine - right.startLine || left.id.localeCompare(right.id, 'en'));
      const activeManifest = await this.#store.getActiveManifest(identity.id);
      if (activeManifest === null) throw new Error('Codebase index was removed while reading context.');
      if (activeManifest.generation !== manifest.generation) {
        if (generationRetry >= 2) throw new Error('Active index changed repeatedly while reading context; retry the request.');
        return this.getContext(chunkId, codebase, before, after, generationRetry + 1);
      }
      const index = chunks.findIndex(chunk => chunk.id === chunkId);
      if (index === -1) return [target];
      return chunks.slice(Math.max(0, index - Math.max(0, before)), index + Math.max(0, after) + 1);
    }
    throw new Error('Chunk was not found in the selected indexes.');
  }

  async getFile(
    codebaseSelector: string,
    relativePath: string,
    options: { startLine?: number; endLine?: number } = {}
  ): Promise<FileReadResult> {
    const targets = await this.resolveCodebases(codebaseSelector);
    const target = targets[0];
    if (target === undefined) throw new Error('Codebase was not found.');
    const key = relativePathKey(relativePath);
    const manifestEntry = Object.hasOwn(target.manifest.files, key) ? target.manifest.files[key] : undefined;
    if (manifestEntry === undefined) throw new Error('File is not part of the active index.');
    const path = await resolveExistingInsideRoot(target.codebase.root, manifestEntry.relativePath);
    assertInsideRoot(target.codebase.root, path);
    const current = await readBoundedFile(target.codebase.root, path, this.#config.maxFileBytes);
    if (!current.isFile) throw new Error('Requested path is not a regular file.');
    const content = current.content;
    const lines = content.split(/\r?\n/u);
    const startLine = Math.max(1, options.startLine ?? 1);
    const endLine = Math.min(lines.length, options.endLine ?? lines.length);
    if (startLine > endLine) throw new Error('Requested line range is invalid.');
    const selected = lines.slice(startLine - 1, endLine).join('\n');
    if (selected.length > this.#config.maxResponseChars && options.startLine === undefined && options.endLine === undefined) {
      throw new Error('File exceeds the safe response limit; request an explicit bounded line range.');
    }
    if (selected.length > this.#config.maxResponseChars) throw new Error('Requested line range exceeds the safe response limit.');
    const currentFileHash = sha256(content);
    return {
      codebase: target.codebase.name,
      relativePath: manifestEntry.relativePath,
      startLine,
      endLine,
      content: selected,
      stale: currentFileHash !== manifestEntry.fileHash,
      indexedFileHash: manifestEntry.fileHash,
      currentFileHash
    };
  }

  async #searchOne(
    codebase: CodebaseIdentity,
    manifest: IndexManifest,
    input: SearchCodeInput & { limit: number }
  ): Promise<SearchCodeResult> {
    input.signal?.throwIfAborted();
    const pathPrefix = pathPrefixFromGlob(input.pathFilter);
    const candidateLimit = input.pathFilter !== undefined && pathPrefix === undefined
      ? Math.min(1_000, Math.max(100, input.limit * 20))
      : Math.max(30, input.limit * 3);
    const filter = {
      limit: candidateLimit,
      includeTests: input.includeTests ?? true,
      ...(input.language === undefined ? {} : { languages: [input.language] }),
      ...(pathPrefix === undefined ? {} : { pathPrefix })
    };
    const [rawLexicalHits, exactSymbolHits] = await Promise.all([
      this.#store.lexicalSearch(codebase.id, input.query, filter),
      this.#store.symbolSearch(codebase.id, input.query, filter)
    ]);
    const lexicalHits = rawLexicalHits.filter(hit => pathMatches(hit.chunk.relativePath, input.pathFilter));
    const symbolPool = new Map(
      [...exactSymbolHits.map(hit => hit.chunk), ...lexicalHits.map(hit => hit.chunk)]
        .filter(chunk => pathMatches(chunk.relativePath, input.pathFilter))
        .map(chunk => [chunk.id, chunk])
    );
    const symbolHits = rankSymbols([...symbolPool.values()], input.query, candidateLimit);
    const diagnostics: string[] = [];
    let vectorHits: RankedChunk[] = [];
    let vectorQueryRan = false;
    let activeFingerprint = 'lexical-only';
    let degraded = false;
    const vectorManifests = Object.values(manifest.vectors);
    const remote = vectorManifests.find(vector => vector.fingerprint.provider === 'openrouter');
    const local = vectorManifests.find(vector => vector.fingerprint.provider === 'local');
    const choices = remote === undefined ? (local === undefined ? [] : [local]) : local === undefined ? [remote] : [remote, local];
    for (const choice of choices) {
      if (
        choice.fingerprint.provider === 'openrouter' &&
        (input.allowRemoteTransmission !== true || this.#config.openRouter.sourceTransmissionDefault !== 'allow')
      ) {
        diagnostics.push('remote query transmission denied by the global or per-operation gate; trying matching local vector index');
        continue;
      }
      try {
        const provider = providerForFingerprint(choice.fingerprint, this.#config, input.allowRemoteTransmission === true);
        const live = await provider.fingerprint();
        if (!embeddingFingerprintsEqual(live, choice.fingerprint)) {
          diagnostics.push(`vector fingerprint ${choice.fingerprintId} is incompatible with the live provider`);
          continue;
        }
        const queryVector = await provider.embedQuery(
          input.query,
          input.signal === undefined ? {} : { signal: input.signal }
        );
        const stored = await this.#store.vectorSearch(codebase.id, live, queryVector, filter);
        vectorQueryRan = true;
        vectorHits = stored
          .filter(hit => pathMatches(hit.chunk.relativePath, input.pathFilter))
          .map(hit => ({ chunk: hit.chunk, score: hit.score }));
        activeFingerprint = embeddingFingerprintId(live);
        if (choice.fingerprint.provider === 'local' && remote !== undefined) {
          diagnostics.push('remote provider unavailable or denied; matching local fallback index used');
        }
        break;
      } catch (error) {
        rethrowIfCancelled(error, input.signal);
        diagnostics.push(`${choice.fingerprint.provider} vector search unavailable: ${error instanceof Error ? error.message : 'provider failed'}`);
      }
    }
    if (!vectorQueryRan) {
      degraded = true;
      diagnostics.push('DEGRADED MODE: BM25 and symbol retrieval only; no compatible vector query ran');
    }
    let fused = reciprocalRankFusion(
      {
        lexical: lexicalHits.map(hit => ({ chunk: hit.chunk, score: hit.score })),
        vector: vectorHits,
        symbol: symbolHits
      },
      {
        limit: Math.max(input.limit, 20),
        query: input.query,
        includeTests: input.includeTests ?? true,
        testWeight: 0.9,
        maxPerFile: 2,
        lexicalWeight: 4,
        vectorWeight: 1,
        symbolWeight: 1.3
      }
    );
    const reranker = new OpenRouterReranker(this.#config.openRouter, {
      allowSourceTransmission:
        input.allowRemoteTransmission === true && this.#config.openRouter.sourceTransmissionDefault === 'allow',
      autoBenchmarkApproved: false
    });
    const rerankOutcome = await reranker.rerank({
      query: input.query,
      candidates: fused,
      mode: input.rerank ?? this.#config.openRouter.rerankMode,
      ...(input.signal === undefined ? {} : { signal: input.signal })
    });
    input.signal?.throwIfAborted();
    if (rerankOutcome.applied) fused = applyRerankerScores(fused, rerankOutcome.scores);
    const results = fused.slice(0, input.limit).map(candidate => {
      const result: SearchResult & { content?: string } = this.#toResult(
        codebase,
        manifest,
        candidate.chunk,
        candidate,
        activeFingerprint,
        degraded
      );
      if (input.includeContent === true) result.content = candidate.chunk.content;
      return result;
    });
    this.#logger.debug('Completed hybrid code search.', {
      codebaseId: codebase.id,
      lexicalCandidates: lexicalHits.length,
      vectorCandidates: vectorHits.length,
      results: results.length,
      degraded
    });
    return {
      results,
      degraded,
      diagnostic: diagnostics,
      searchedCodebases: [codebase.name],
      reranker: rerankOutcome.diagnostic
    };
  }

  #toResult(
    codebase: CodebaseIdentity,
    manifest: IndexManifest,
    chunk: CodeChunk,
    scores: FusedChunk | Omit<FusedChunk, 'chunk'>,
    fingerprint: string,
    degraded: boolean
  ): SearchResult {
    return {
      chunkId: chunk.id,
      codebase: codebase.name,
      relativePath: chunk.relativePath,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      symbol: chunk.symbol,
      chunkType: chunk.chunkType,
      language: chunk.language,
      snippet: chunk.snippet,
      lexicalScore: scores.lexicalScore,
      lexicalRank: scores.lexicalRank,
      vectorScore: scores.vectorScore,
      vectorRank: scores.vectorRank,
      symbolScore: scores.symbolScore,
      fusedScore: scores.fusedScore,
      rerankerScore: scores.rerankerScore,
      embeddingFingerprint: fingerprint,
      indexFreshness: manifest.lastIndexedAt,
      degraded,
      symbolMatchKind: null
    };
  }
}
