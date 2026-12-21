import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IndexingService } from '../../src/indexing/indexer.js';
import { WatcherManager } from '../../src/mcp/watcher-manager.js';
import { relativePathKey } from '../../src/security/paths.js';
import type { LanceGenerationStore } from '../../src/storage/index.js';
import type { FileManifestEntry, IndexManifest, RegistryEntry } from '../../src/types.js';
import { sha256 } from '../../src/utils/hash.js';
import {
  makeAppConfig,
  makeTemporaryDirectory,
  removeTemporaryDirectory,
  silentLogger,
  waitUntil
} from './helpers.js';

interface StoreHarness {
  store: LanceGenerationStore;
  manifests: Map<string, IndexManifest>;
}

function manifest(root: string, id: string, files: Record<string, FileManifestEntry> = {}): IndexManifest {
  const now = new Date().toISOString();
  const canonicalRoot = resolve(root);
  return {
    schemaVersion: 1,
    generation: `generation-${id}`,
    createdAt: now,
    activatedAt: now,
    codebase: {
      id,
      name: id,
      root: canonicalRoot,
      rootKey: canonicalRoot.replaceAll('\\', '/').toLocaleLowerCase('en-US')
    },
    chunkerFingerprint: 'watcher-manager-test',
    lexicalTable: `chunks_${id}`,
    files,
    vectors: {},
    git: {
      enabled: false,
      commitCount: 0,
      lastCommit: '',
      tableName: ''
    },
    fileCount: Object.keys(files).length,
    chunkCount: Object.keys(files).length,
    lastIndexedAt: now
  };
}

function storeHarness(input: readonly IndexManifest[]): StoreHarness {
  const manifests = new Map(input.map(item => [item.codebase.id, item]));
  const codebases = Object.fromEntries(
    input.map(item => {
      const entry: RegistryEntry = {
        codebase: item.codebase,
        activeGeneration: item.generation,
        manifestPath: `${item.generation}/manifest.json`,
        updatedAt: item.lastIndexedAt
      };
      return [item.codebase.id, entry];
    })
  );
  const store = {
    getRegistry: vi.fn(async () => ({
      registry: { schemaVersion: 1, codebases },
      recoveredRegistryEntries: 0
    })),
    getActiveManifest: vi.fn(async (codebaseId: string) => manifests.get(codebaseId) ?? null)
  } as unknown as LanceGenerationStore;
  return { store, manifests };
}

function enabledConfig(root: string) {
  return {
    ...makeAppConfig(join(root, 'index-data'), join(root, 'model-cache')),
    watcherEnabled: true
  };
}

async function fileEntry(root: string, relativePath: string): Promise<FileManifestEntry> {
  const absolutePath = join(root, relativePath);
  const [content, information] = await Promise.all([readFile(absolutePath), stat(absolutePath)]);
  return {
    relativePath,
    pathKey: relativePathKey(relativePath),
    fileHash: sha256(content),
    size: information.size,
    modifiedAtMs: information.mtimeMs,
    chunkIds: []
  };
}

describe('WatcherManager integration', () => {
  const temporaryDirectories: string[] = [];
  const managers: WatcherManager[] = [];

  afterEach(async () => {
    await Promise.all(managers.splice(0).map(async manager => manager.close()));
    await Promise.all(temporaryDirectories.splice(0).map(removeTemporaryDirectory));
  });

  it('isolates attachment failures and performs an authoritative local startup reconcile', async () => {
    const base = await makeTemporaryDirectory('code-search-watcher-manager-');
    temporaryDirectories.push(base);
    const goodRoot = join(base, 'good');
    await mkdir(goodRoot, { recursive: true });
    const bad = manifest(join(base, 'missing'), 'bad-codebase');
    const good = manifest(goodRoot, 'good-codebase');
    const harness = storeHarness([bad, good]);
    const calls: Array<{ codebaseId: string; allowRemoteSourceTransmission?: boolean }> = [];
    const indexing = {
      updateIndex: vi.fn(async (input: { codebaseId: string; allowRemoteSourceTransmission?: boolean }) => {
        calls.push(input);
      })
    } as unknown as IndexingService;
    const manager = new WatcherManager(enabledConfig(base), harness.store, indexing, silentLogger);
    managers.push(manager);

    await manager.attachExisting();

    expect(manager.status('bad-codebase')).toMatchObject({
      attached: false,
      automaticReconcile: false,
      reconcilePending: true
    });
    expect(manager.status('bad-codebase').lastReconcileFailure).not.toBe('');
    await waitUntil(() => manager.status('good-codebase').reconcilePending === false);
    expect(manager.status('good-codebase')).toMatchObject({
      attached: true,
      automaticReconcile: true,
      reconcileAttempts: 0,
      lastReconcileFailure: ''
    });
    expect(calls).toEqual([
      { codebaseId: 'good-codebase', allowRemoteSourceTransmission: false }
    ]);
  });

  it('keeps a failed reconcile visibly pending and retries it without remote consent', async () => {
    const root = await makeTemporaryDirectory('code-search-watcher-retry-');
    temporaryDirectories.push(root);
    const indexed = manifest(root, 'retry-codebase');
    const harness = storeHarness([indexed]);
    const calls: Array<{ codebaseId: string; allowRemoteSourceTransmission?: boolean }> = [];
    let failuresRemaining = 1;
    const indexing = {
      updateIndex: vi.fn(async (input: { codebaseId: string; allowRemoteSourceTransmission?: boolean }) => {
        calls.push(input);
        if (failuresRemaining > 0) {
          failuresRemaining -= 1;
          throw new Error('synthetic local reconciliation failure');
        }
      })
    } as unknown as IndexingService;
    const manager = new WatcherManager(enabledConfig(root), harness.store, indexing, silentLogger);
    managers.push(manager);

    await manager.attachExisting();
    await waitUntil(() => calls.length === 1 && manager.status('retry-codebase').reconcileAttempts === 1);
    expect(manager.status('retry-codebase')).toMatchObject({
      attached: true,
      automaticReconcile: true,
      reconcilePending: true,
      lastReconcileFailure: 'synthetic local reconciliation failure'
    });
    expect(manager.status('retry-codebase').diagnostic).toContain('pending retry');

    await waitUntil(() => calls.length >= 2 && manager.status('retry-codebase').reconcilePending === false);
    expect(manager.status('retry-codebase')).toMatchObject({
      reconcileAttempts: 0,
      lastReconcileFailure: ''
    });
    expect(manager.status('retry-codebase').lastReconcileAt).not.toBe('');
    expect(calls.every(call => call.allowRemoteSourceTransmission === false)).toBe(true);
  });

  it('uses the active manifest fingerprint to suppress unchanged write hints', async () => {
    const root = await makeTemporaryDirectory('code-search-watcher-fingerprint-');
    temporaryDirectories.push(root);
    const relativePath = 'session.ts';
    const absolutePath = join(root, relativePath);
    const original = 'export const session = "stable";\n';
    await writeFile(absolutePath, original, 'utf8');
    const entry = await fileEntry(root, relativePath);
    const indexed = manifest(root, 'fingerprint-codebase', { [entry.pathKey]: entry });
    const harness = storeHarness([indexed]);
    const calls: Array<{ codebaseId: string; allowRemoteSourceTransmission?: boolean }> = [];
    const indexing = {
      updateIndex: vi.fn(async (input: { codebaseId: string; allowRemoteSourceTransmission?: boolean }) => {
        calls.push(input);
        const next = await fileEntry(root, relativePath);
        const active = harness.manifests.get(input.codebaseId);
        if (active !== undefined) {
          harness.manifests.set(input.codebaseId, {
            ...active,
            files: { [next.pathKey]: next },
            lastIndexedAt: new Date().toISOString()
          });
        }
      })
    } as unknown as IndexingService;
    const manager = new WatcherManager(enabledConfig(root), harness.store, indexing, silentLogger);
    managers.push(manager);

    await manager.attachExisting();
    await waitUntil(() => calls.length === 1 && manager.status('fingerprint-codebase').reconcilePending === false);
    const eventBefore = manager.status('fingerprint-codebase').health?.lastEventAt ?? '';

    await writeFile(absolutePath, original, 'utf8');
    await waitUntil(() => (manager.status('fingerprint-codebase').health?.lastEventAt ?? '') !== eventBefore);
    await new Promise(resolvePromise => setTimeout(resolvePromise, 1_000));
    expect(calls).toHaveLength(1);

    await writeFile(absolutePath, 'export const session = "changed";\n', 'utf8');
    await waitUntil(() => calls.length >= 2);
    expect(calls.every(call => call.allowRemoteSourceTransmission === false)).toBe(true);
  });

  it('ignores configured data and model roots nested inside the watched codebase', async () => {
    const root = await makeTemporaryDirectory('code-search-watcher-exclusions-');
    temporaryDirectories.push(root);
    const indexed = manifest(root, 'excluded-roots-codebase');
    const harness = storeHarness([indexed]);
    const updateIndex = vi.fn(async () => undefined);
    const config = enabledConfig(root);
    const manager = new WatcherManager(
      config,
      harness.store,
      { updateIndex } as unknown as IndexingService,
      silentLogger
    );
    managers.push(manager);

    await manager.attachExisting();
    await waitUntil(() => updateIndex.mock.calls.length === 1 && !manager.status(indexed.codebase.id).reconcilePending);
    await mkdir(config.dataDir, { recursive: true });
    await mkdir(config.modelCacheDir, { recursive: true });
    await writeFile(join(config.dataDir, 'generation.tmp'), 'data', 'utf8');
    await writeFile(join(config.modelCacheDir, 'model.tmp'), 'model', 'utf8');
    await new Promise(resolvePromise => setTimeout(resolvePromise, 1_000));
    expect(updateIndex).toHaveBeenCalledTimes(1);
  });

  it('never attaches automatic reconciliation to an index containing remote vectors', async () => {
    const root = await makeTemporaryDirectory('code-search-watcher-remote-');
    temporaryDirectories.push(root);
    const indexed = manifest(root, 'remote-codebase');
    indexed.vectors.remote = {
      fingerprintId: 'remote',
      fingerprint: {
        provider: 'openrouter',
        model: 'remote-test-model',
        revision: 'test',
        dimension: 2,
        dtype: 'float32',
        normalized: true,
        queryPrefix: '',
        documentPrefix: '',
        chunkerSchemaVersion: 1
      },
      tableName: 'remote_vectors',
      chunkCount: 0,
      builtAt: indexed.lastIndexedAt
    };
    const harness = storeHarness([indexed]);
    const updateIndex = vi.fn();
    const manager = new WatcherManager(
      enabledConfig(root),
      harness.store,
      { updateIndex } as unknown as IndexingService,
      silentLogger
    );
    managers.push(manager);

    await manager.attachExisting();

    expect(manager.status('remote-codebase')).toMatchObject({
      attached: false,
      automaticReconcile: false,
      reconcilePending: false,
      lastReconcileFailure: ''
    });
    expect(manager.status('remote-codebase').diagnostic).toContain('explicit transmission consent');
    expect(updateIndex).not.toHaveBeenCalled();
  });
});
