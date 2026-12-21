import { existsSync } from 'node:fs';
import { appendFile as appendFileAsync, cp as cpAsync, mkdir as mkdirAsync, readFile as readFileAsync, unlink as unlinkAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCAL_MODEL_ARTIFACTS, localModelArtifactPath } from '../../src/embeddings/local-model-manifest.js';
import { IndexingService } from '../../src/indexing/indexer.js';
import { SearchService } from '../../src/search/search-service.js';
import { LanceGenerationStore } from '../../src/storage/lance-store.js';
import {
  makeAppConfig,
  makeTemporaryDirectory,
  removeTemporaryDirectory,
  silentLogger
} from './helpers.js';

// This suite must never trigger a model download. An integrity-pinned bundle is
// considered only when all expected artifacts already exist on disk; the
// provider performs the authoritative hash verification before inference.
function cachedLocalModelRoot(): string | undefined {
  const candidates = [
    process.env.CODE_SEARCH_MODEL_CACHE_DIR,
    process.env.LOCALAPPDATA === undefined
      ? undefined
      : join(process.env.LOCALAPPDATA, 'codex-code-search-mcp', 'models'),
    join(process.cwd(), '.cache', 'models')
  ].filter((value): value is string => value !== undefined && value.length > 0);
  return candidates.find(candidate =>
    LOCAL_MODEL_ARTIFACTS.every(artifact => existsSync(localModelArtifactPath(candidate, artifact)))
  );
}

const fixtureSource = resolve('tests/fixtures/sample-codebase');
const localModelRoot = cachedLocalModelRoot();

describe('IndexingService and SearchService integration', () => {
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map(removeTemporaryDirectory));
  });

  it('indexes the fixture in lexical degraded mode, returns source locations, and incrementally reconciles files', async () => {
    const temporary = await makeTemporaryDirectory('code-search-index-');
    temporaryDirectories.push(temporary);
    const codebaseRoot = join(temporary, 'sample-codebase');
    await cpAsync(fixtureSource, codebaseRoot, { recursive: true });
    const config = makeAppConfig(join(temporary, 'data'), join(temporary, 'missing-model-cache'));
    const store = new LanceGenerationStore({ dataDir: config.dataDir }, silentLogger);
    await store.initialize();
    const indexing = new IndexingService(store, config, silentLogger);
    const search = new SearchService(store, config, silentLogger);

    const indexed = await indexing.indexCodebase({
      path: codebaseRoot,
      name: 'fixture-lexical',
      embeddingProvider: 'openrouter',
      allowRemoteSourceTransmission: false,
      includeGitHistory: false
    });
    expect(indexed.degraded).toBe(true);
    expect(indexed.manifest.fileCount).toBeGreaterThan(10);
    expect(indexed.manifest.chunkCount).toBeGreaterThan(indexed.manifest.fileCount);
    expect(Object.keys(indexed.manifest.vectors)).toEqual([]);
    expect(indexed.warnings.join('\n')).toMatch(/not explicitly allowed/iu);

    const bm25 = await search.searchCode({
      query: 'case-insensitive Bearer credential access token',
      codebase: indexed.manifest.codebase.id,
      limit: 8,
      includeTests: false,
      includeContent: true,
      rerank: 'off'
    });
    expect(bm25.degraded).toBe(true);
    expect(bm25.diagnostic.join('\n')).toMatch(/BM25/iu);
    expect(bm25.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ relativePath: 'src/auth/access-token.ts', degraded: true })
      ])
    );

    const symbols = await search.searchSymbol({
      query: 'restoreUserSession',
      codebase: indexed.manifest.codebase.id,
      limit: 5,
      includeTests: true
    });
    const exact = symbols.results.find(result =>
      result.symbol === 'restoreUserSession' &&
      result.relativePath === 'src/auth/session-restoration.ts' &&
      result.symbolMatchKind === 'definition'
    );
    expect(exact).toBeDefined();
    if (exact === undefined) throw new Error('Expected exact symbol result was not returned.');
    const indexedSource = await readFileAsync(join(codebaseRoot, exact.relativePath), 'utf8');
    const indexedLines = indexedSource.split(/\r?\n/u);
    expect(exact.startLine).toBeGreaterThanOrEqual(1);
    expect(exact.endLine).toBeLessThanOrEqual(indexedLines.length);
    expect(indexedLines.slice(exact.startLine - 1, exact.endLine).join('\n')).toContain('restoreUserSession');

    const references = await search.searchSymbol({
      query: 'validateAccessToken',
      codebase: indexed.manifest.codebase.id,
      limit: 12,
      includeTests: false
    });
    expect(references.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        relativePath: 'src/auth/auth-middleware.ts',
        symbolMatchKind: 'reference'
      })
    ]));

    const context = await search.getContext(exact.chunkId, indexed.manifest.codebase.id, 1, 1);
    expect(context.some(chunk => chunk.id === exact.chunkId)).toBe(true);
    expect(context.every(chunk => chunk.relativePath === exact.relativePath)).toBe(true);
    const file = await search.getFile(
      indexed.manifest.codebase.id,
      'src/auth/access-token.ts',
      { startLine: 1, endLine: 8 }
    );
    expect(file).toMatchObject({
      codebase: 'fixture-lexical',
      relativePath: 'src/auth/access-token.ts',
      startLine: 1,
      endLine: 8,
      stale: false
    });
    expect(file.content).toContain('AccessTokenClaims');
    await expect(
      search.getFile(indexed.manifest.codebase.id, '../sample-codebase/src/auth/access-token.ts')
    ).rejects.toThrow(/not part of the active index/iu);

    await writeFileAsync(
      join(codebaseRoot, 'src', 'new-session-audit.ts'),
      'export function auditRestoredSession(): string { return "session-audit-marker"; }\n',
      'utf8'
    );
    await appendFileAsync(
      join(codebaseRoot, 'src', 'auth', 'access-token.ts'),
      '\nexport const integrationModificationMarker = "modified-access-token";\n',
      'utf8'
    );
    await unlinkAsync(join(codebaseRoot, 'src', 'cache', 'retry-cache-warmup.ts'));

    const updated = await indexing.updateIndex({ codebaseId: indexed.manifest.codebase.id });
    expect(updated.scan).toMatchObject({ added: 1, modified: 1, deleted: 1 });
    expect(updated.manifest.generation).not.toBe(indexed.manifest.generation);
    expect(Object.values(updated.manifest.files).some(fileEntry =>
      fileEntry.relativePath === 'src/new-session-audit.ts'
    )).toBe(true);
    expect(Object.values(updated.manifest.files).some(fileEntry =>
      fileEntry.relativePath === 'src/cache/retry-cache-warmup.ts'
    )).toBe(false);
    const addedSearch = await search.searchCode({
      query: 'session-audit-marker',
      codebase: indexed.manifest.codebase.id,
      limit: 5,
      rerank: 'off'
    });
    expect(addedSearch.results[0]?.relativePath).toBe('src/new-session-audit.ts');
    await expect(
      search.getFile(indexed.manifest.codebase.id, 'src/cache/retry-cache-warmup.ts')
    ).rejects.toThrow(/not part of the active index/iu);
  }, 60_000);

  it('persists scan policy, excludes custom cache roots, and bounds reads of files that grow after indexing', async () => {
    const temporary = await makeTemporaryDirectory('code-search-policy-');
    temporaryDirectories.push(temporary);
    const codebaseRoot = join(temporary, 'policy-codebase');
    const sourceDirectory = join(codebaseRoot, 'src');
    const dataDirectory = join(codebaseRoot, 'private-index-state');
    const modelDirectory = join(codebaseRoot, 'downloaded-model-bundle');
    await cpAsync(fixtureSource, codebaseRoot, { recursive: true });
    await writeFileAsync(join(sourceDirectory, 'policy-visible.ts'), 'export const policyVisible = true;\n', 'utf8');
    await writeFileAsync(join(sourceDirectory, 'policy-excluded.ts'), 'export const policyExcluded = true;\n', 'utf8');
    const config = makeAppConfig(dataDirectory, modelDirectory);
    const store = new LanceGenerationStore({ dataDir: config.dataDir }, silentLogger);
    await store.initialize();
    await mkdirAsync(modelDirectory, { recursive: true });
    await writeFileAsync(join(dataDirectory, 'must-not-index.ts'), 'export const privateIndexRow = true;\n', 'utf8');
    await writeFileAsync(join(modelDirectory, 'must-not-index.ts'), 'export const privateModelRow = true;\n', 'utf8');
    const indexing = new IndexingService(store, config, silentLogger);
    const search = new SearchService(store, config, silentLogger);

    const indexed = await indexing.indexCodebase({
      path: codebaseRoot,
      name: 'policy-fixture',
      embeddingProvider: 'openrouter',
      allowRemoteSourceTransmission: false,
      includeGitHistory: false,
      exclude: ['src/policy-excluded.ts']
    });
    const indexedPaths = Object.values(indexed.manifest.files).map(file => file.relativePath);
    expect(indexed.manifest.scanPolicy).toEqual({ include: [], exclude: ['src/policy-excluded.ts'] });
    expect(indexedPaths).toContain('src/policy-visible.ts');
    expect(indexedPaths).not.toContain('src/policy-excluded.ts');
    expect(indexedPaths.every(path => !path.startsWith('private-index-state/'))).toBe(true);
    expect(indexedPaths.every(path => !path.startsWith('downloaded-model-bundle/'))).toBe(true);

    await writeFileAsync(join(sourceDirectory, 'policy-excluded.ts'), 'export const policyExcludedChanged = true;\n', 'utf8');
    const updated = await indexing.updateIndex({ codebaseId: indexed.manifest.codebase.id });
    expect(updated.manifest.scanPolicy).toEqual(indexed.manifest.scanPolicy);
    expect(Object.values(updated.manifest.files).some(file => file.relativePath === 'src/policy-excluded.ts')).toBe(false);

    await writeFileAsync(
      join(sourceDirectory, 'policy-visible.ts'),
      'x'.repeat(config.maxFileBytes + 1),
      'utf8'
    );
    await expect(
      search.getFile(indexed.manifest.codebase.id, 'src/policy-visible.ts', { startLine: 1, endLine: 1 })
    ).rejects.toThrow(/safe file-size limit/iu);
  }, 60_000);

  it.skipIf(localModelRoot === undefined)(
    'runs offline MiniLM hybrid retrieval and reuses unchanged embeddings on update',
    async () => {
      if (localModelRoot === undefined) throw new Error('Vitest executed a cache-guarded local-model test unexpectedly.');
      const temporary = await makeTemporaryDirectory('code-search-hybrid-');
      temporaryDirectories.push(temporary);
      const codebaseRoot = join(temporary, 'sample-codebase');
      await cpAsync(fixtureSource, codebaseRoot, { recursive: true });
      const config = makeAppConfig(join(temporary, 'data'), localModelRoot);
      const store = new LanceGenerationStore({ dataDir: config.dataDir }, silentLogger);
      await store.initialize();
      const indexing = new IndexingService(store, config, silentLogger);
      const search = new SearchService(store, config, silentLogger);

      const indexed = await indexing.indexCodebase({
        path: codebaseRoot,
        name: 'fixture-hybrid',
        embeddingProvider: 'local',
        includeGitHistory: false
      });
      expect(indexed.degraded).toBe(false);
      const vectorManifest = Object.values(indexed.manifest.vectors)[0];
      expect(vectorManifest?.fingerprint.provider).toBe('local');
      if (vectorManifest === undefined) throw new Error('Local vector manifest was not created.');

      const hybrid = await search.searchCode({
        query: 'restore a browser user session and rotate an expired credential',
        codebase: indexed.manifest.codebase.id,
        includeTests: false,
        limit: 8,
        rerank: 'off'
      });
      expect(hybrid.degraded).toBe(false);
      expect(hybrid.results.some(result => result.vectorScore !== null)).toBe(true);
      expect(hybrid.results.some(result => result.relativePath === 'src/auth/session-restoration.ts')).toBe(true);

      const before = await store.readAllVectors(indexed.manifest.codebase.id, vectorManifest.fingerprint);
      const reusable = before.find(record => record.chunk.relativePath === 'src/client/retry-policy.ts');
      expect(reusable).toBeDefined();
      await appendFileAsync(
        join(codebaseRoot, 'src', 'auth', 'access-token.ts'),
        '\n// integration-only local embedding update\n',
        'utf8'
      );
      const updated = await indexing.updateIndex({ codebaseId: indexed.manifest.codebase.id });
      expect(updated.scan.modified).toBe(1);
      const after = await store.readAllVectors(updated.manifest.codebase.id, vectorManifest.fingerprint);
      const reusedAfter = after.find(record => record.chunk.id === reusable?.chunk.id);
      expect(reusedAfter?.vector).toEqual(reusable?.vector);
    },
    120_000
  );
});
