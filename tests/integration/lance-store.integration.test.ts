import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { LanceGenerationStore } from '../../src/storage/index.js';
import {
  makeChunk,
  makeCodebase,
  makeFingerprint,
  makeManifest,
  makeTemporaryDirectory,
  removeTemporaryDirectory,
  silentLogger
} from './helpers.js';

describe('LanceGenerationStore integration', () => {
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map(removeTemporaryDirectory));
  });

  it('atomically activates FTS and fingerprint-isolated vector tables after staged upserts and deletes', async () => {
    const temporary = await makeTemporaryDirectory('code-search-lance-');
    temporaryDirectories.push(temporary);
    const codebase = await makeCodebase(join(temporary, 'codebase'));
    const store = new LanceGenerationStore(
      { dataDir: join(temporary, 'data'), createVectorIndexAtRows: 10_000 },
      silentLogger
    );
    await store.initialize();

    const fingerprintA = makeFingerprint('integration-model-a');
    const fingerprintB = makeFingerprint('integration-model-b');
    const auth = makeChunk(codebase.id, 'restoreSession', {
      relativePath: 'src/auth/session.ts',
      symbol: 'restoreSession',
      content: 'export function restoreSession() { return "old credential"; }'
    });
    const cache = makeChunk(codebase.id, 'warmCache', {
      relativePath: 'src/cache/warm.ts',
      symbol: 'warmCache',
      content: 'export function warmCache() { return "partition"; }'
    });
    const stage = await store.createGeneration({
      codebase,
      generation: 'generation-one',
      chunks: [auth, cache],
      vectors: [
        { fingerprint: fingerprintA, records: [{ chunk: auth, vector: [1, 0] }, { chunk: cache, vector: [0, 1] }] },
        { fingerprint: fingerprintB, records: [{ chunk: auth, vector: [0, 1] }, { chunk: cache, vector: [1, 0] }] }
      ]
    });

    const updatedAuth = makeChunk(codebase.id, auth.id, {
      relativePath: auth.relativePath,
      pathKey: auth.pathKey,
      symbol: auth.symbol,
      content: 'export function restoreSession() { return "rotating refresh credential"; }'
    });
    const retry = makeChunk(codebase.id, 'retryRequest', {
      relativePath: 'src/client/retry.ts',
      symbol: 'retryRequest',
      content: 'export function retryRequest() { return "exponential jitter"; }'
    });
    await store.upsertChunks(stage, [updatedAuth, retry]);
    await store.upsertVectors(stage, fingerprintA, [
      { chunk: updatedAuth, vector: [0.95, 0.05] },
      { chunk: retry, vector: [0.2, 0.8] }
    ]);
    await store.upsertVectors(stage, fingerprintB, [
      { chunk: updatedAuth, vector: [0.05, 0.95] },
      { chunk: retry, vector: [0.8, 0.2] }
    ]);
    await expect(store.deleteChunks(stage, [cache.id])).resolves.toBe(1);

    const active = await store.commitGeneration(
      stage,
      makeManifest(stage, [updatedAuth, retry], [fingerprintA, fingerprintB])
    );
    expect(active.generation).toBe('generation-one');
    const registry = await store.getRegistry();
    expect(registry.registry.codebases[codebase.id]?.activeGeneration).toBe('generation-one');

    const lexical = await store.lexicalSearch(codebase.id, 'rotating refresh credential');
    expect(lexical[0]?.chunk.id).toBe(updatedAuth.id);
    expect(lexical.some(hit => hit.chunk.id === cache.id)).toBe(false);
    const exactSymbols = await store.symbolSearch(codebase.id, 'restoreSession');
    expect(exactSymbols.some(hit => hit.chunk.id === updatedAuth.id)).toBe(true);

    const vectorA = await store.vectorSearch(codebase.id, fingerprintA, [1, 0], { limit: 2 });
    const vectorB = await store.vectorSearch(codebase.id, fingerprintB, [1, 0], { limit: 2 });
    expect(vectorA[0]?.chunk.id).toBe(updatedAuth.id);
    expect(vectorB[0]?.chunk.id).toBe(retry.id);
    expect(vectorA[0]?.fingerprintId).not.toBe(vectorB[0]?.fingerprintId);

    const incompatible = makeFingerprint('integration-model-c');
    await expect(store.vectorSearch(codebase.id, incompatible, [1, 0])).rejects.toThrow(
      /requested fingerprint/iu
    );
    const status = await store.status(codebase.id);
    expect(status).toMatchObject({
      activeGeneration: 'generation-one',
      lexicalRows: 2,
      lexicalIndexReady: true,
      stagingGenerations: 0
    });
    expect(status.vectorTables).toHaveLength(2);
    expect(status.vectorTables.every(table => table.rowCount === 2)).toBe(true);
    await store.recordLastFailure(codebase.id, 'synthetic persisted failure');
    const reopened = new LanceGenerationStore({ dataDir: join(temporary, 'data') }, silentLogger);
    await reopened.initialize();
    expect((await reopened.status(codebase.id)).lastFailure).toBe('synthetic persisted failure');

    await reopened.recordLastFailure(codebase.id, '');
    expect((await store.status(codebase.id)).lastFailure).toBe('');

  });

  it('preserves the prior active generation when a staged activation fails validation', async () => {
    const temporary = await makeTemporaryDirectory('code-search-generation-');
    temporaryDirectories.push(temporary);
    const codebase = await makeCodebase(join(temporary, 'codebase'), 'activation-codebase');
    const store = new LanceGenerationStore({ dataDir: join(temporary, 'data') }, silentLogger);
    await store.initialize();

    const firstChunk = makeChunk(codebase.id, 'stableVersion');
    const firstStage = await store.createGeneration({
      codebase,
      generation: 'stable-generation',
      chunks: [firstChunk]
    });
    await store.commitGeneration(firstStage, makeManifest(firstStage, [firstChunk]));

    const replacement = makeChunk(codebase.id, 'replacementVersion');
    const interruptedStage = await store.createGeneration({
      codebase,
      generation: 'interrupted-generation',
      chunks: [replacement]
    });
    const invalidManifest = makeManifest(interruptedStage, [replacement]);
    invalidManifest.chunkCount = 2;
    await expect(store.commitGeneration(interruptedStage, invalidManifest)).rejects.toThrow(/chunk count/iu);

    const stillActive = await store.getActiveManifest(codebase.id);
    expect(stillActive?.generation).toBe('stable-generation');
    await expect(store.readAllChunks(codebase.id)).resolves.toEqual([
      expect.objectContaining({ id: firstChunk.id })
    ]);
    expect((await store.status(codebase.id)).stagingGenerations).toBe(1);
    await expect(store.discardGeneration(interruptedStage)).resolves.toBe(true);
  });

  it('refuses to activate a generation built from a stale active snapshot', async () => {
    const temporary = await makeTemporaryDirectory('code-search-stale-generation-');
    temporaryDirectories.push(temporary);
    const codebase = await makeCodebase(join(temporary, 'codebase'), 'stale-build-codebase');
    const store = new LanceGenerationStore({ dataDir: join(temporary, 'data') }, silentLogger);
    await store.initialize();

    const stableChunk = makeChunk(codebase.id, 'stableVersion');
    const stableStage = await store.createGeneration({
      codebase,
      generation: 'stable-generation',
      chunks: [stableChunk]
    });
    await store.commitGeneration(stableStage, makeManifest(stableStage, [stableChunk]), {
      expectedActiveGeneration: null
    });

    const newerChunk = makeChunk(codebase.id, 'newerVersion');
    const newerStage = await store.createGeneration({
      codebase,
      generation: 'newer-generation',
      chunks: [newerChunk]
    });
    const staleChunk = makeChunk(codebase.id, 'staleVersion');
    const staleStage = await store.createGeneration({
      codebase,
      generation: 'stale-generation',
      chunks: [staleChunk]
    });

    await store.commitGeneration(newerStage, makeManifest(newerStage, [newerChunk]), {
      expectedActiveGeneration: 'stable-generation'
    });
    await expect(
      store.commitGeneration(staleStage, makeManifest(staleStage, [staleChunk]), {
        expectedActiveGeneration: 'stable-generation'
      })
    ).rejects.toThrow(/stale activation was refused/iu);

    expect((await store.getActiveManifest(codebase.id))?.generation).toBe('newer-generation');
    await expect(store.discardGeneration(staleStage)).resolves.toBe(true);
  });

  it('rebuilds a corrupt or stale registry from authoritative current pointers', async () => {
    const temporary = await makeTemporaryDirectory('code-search-registry-recovery-');
    temporaryDirectories.push(temporary);
    const dataDir = join(temporary, 'data');
    const codebase = await makeCodebase(join(temporary, 'codebase'), 'registry-codebase');
    const store = new LanceGenerationStore({ dataDir }, silentLogger);
    await store.initialize();
    const chunk = makeChunk(codebase.id, 'recoverableVersion');
    const stage = await store.createGeneration({ codebase, generation: 'recoverable-generation', chunks: [chunk] });
    await store.commitGeneration(stage, makeManifest(stage, [chunk]));

    const registryPath = join(dataDir, 'indexes', 'registry.json');
    await writeFile(registryPath, '{corrupt', 'utf8');
    const recovered = new LanceGenerationStore({ dataDir }, silentLogger);
    await recovered.initialize();
    expect((await recovered.getRegistry()).registry.codebases[codebase.id]?.activeGeneration)
      .toBe('recoverable-generation');

    await writeFile(registryPath, JSON.stringify({
      schemaVersion: 1,
      codebases: {
        ghost: {
          codebase: { id: 'ghost', name: 'ghost', root: 'C:/missing', rootKey: 'c:/missing' },
          activeGeneration: 'missing-generation',
          manifestPath: 'missing/manifest.json',
          updatedAt: new Date().toISOString()
        }
      }
    }), 'utf8');
    const snapshot = await recovered.getRegistry();
    expect(snapshot.registry.codebases.ghost).toBeUndefined();
    expect(snapshot.registry.codebases[codebase.id]).toBeDefined();
    expect(snapshot.recoveredEntries).toBeGreaterThanOrEqual(2);
    await recovered.repairRegistry();
    expect(await readFile(registryPath, 'utf8')).not.toContain('ghost');

    await writeFile(registryPath, '{corrupt-before-commit', 'utf8');
    const secondChunk = makeChunk(codebase.id, 'committedAfterCorruptRegistry');
    const secondStage = await recovered.createGeneration({
      codebase,
      generation: 'recovered-commit-generation',
      chunks: [secondChunk]
    });
    await recovered.commitGeneration(secondStage, makeManifest(secondStage, [secondChunk]));
    expect((await recovered.getRegistry()).registry.codebases[codebase.id]?.activeGeneration)
      .toBe('recovered-commit-generation');
  });
});
