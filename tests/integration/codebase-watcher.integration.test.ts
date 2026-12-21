import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodebaseWatcher } from '../../src/watcher/codebase-watcher.js';
import type {
  WatchBatch,
  WatchPathFingerprint,
  WatchVerificationRequest
} from '../../src/watcher/types.js';
import { sha256 } from '../../src/utils/hash.js';
import {
  makeTemporaryDirectory,
  removeTemporaryDirectory,
  silentLogger,
  waitUntil
} from './helpers.js';

async function fingerprint(request: WatchVerificationRequest): Promise<WatchPathFingerprint | null> {
  try {
    const [content, information] = await Promise.all([
      readFile(request.absolutePath),
      stat(request.absolutePath)
    ]);
    return {
      hash: sha256(content),
      size: information.size,
      modifiedAtMs: information.mtimeMs
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

describe('CodebaseWatcher integration', () => {
  const temporaryDirectories: string[] = [];
  const watchers: CodebaseWatcher[] = [];

  afterEach(async () => {
    await Promise.all(watchers.splice(0).map(watcher => watcher.close({ flush: false })));
    await Promise.all(temporaryDirectories.splice(0).map(removeTemporaryDirectory));
  });

  it('verifies add, modify, and delete events and stops delivery after close', async () => {
    const root = await makeTemporaryDirectory('code-search-watch-');
    temporaryDirectories.push(root);
    const known = new Map<string, WatchPathFingerprint>();
    const batches: WatchBatch[] = [];
    const watcher = await CodebaseWatcher.start(root, {
      debounceMs: 50,
      maxWaitMs: 250,
      awaitWriteFinishMs: 50,
      usePolling: true,
      pollingIntervalMs: 50,
      verifyPath: fingerprint,
      knownFingerprint: relativePath => known.get(relativePath),
      onBatch: batch => {
        batches.push(batch);
        for (const change of batch.changes) {
          if (change.kind === 'deleted') known.delete(change.relativePath);
          else if (change.fingerprint !== undefined) known.set(change.relativePath, change.fingerprint);
        }
      },
      logger: silentLogger
    });
    watchers.push(watcher);
    await waitUntil(() => watcher.health().ready);

    const sourcePath = join(root, 'session.ts');
    await writeFile(sourcePath, 'export const session = "created";\n', 'utf8');
    await waitUntil(() => batches.some(batch => batch.changes.some(change => change.kind === 'added')));
    const added = batches.flatMap(batch => batch.changes).find(change => change.kind === 'added');
    expect(added).toMatchObject({ relativePath: 'session.ts', verified: true });
    expect(added?.fingerprint?.hash).toBeTruthy();

    await writeFile(sourcePath, 'export const session = "modified and longer";\n', 'utf8');
    await waitUntil(() => batches.some(batch => batch.changes.some(change => change.kind === 'modified')));
    const modified = batches.flatMap(batch => batch.changes).find(change => change.kind === 'modified');
    expect(modified).toMatchObject({ relativePath: 'session.ts', verified: true });
    expect(modified?.previousFingerprint?.hash).toBe(added?.fingerprint?.hash);
    expect(modified?.fingerprint?.hash).not.toBe(added?.fingerprint?.hash);

    await unlink(sourcePath);
    await waitUntil(() => batches.some(batch => batch.changes.some(change => change.kind === 'deleted')));
    const deleted = batches.flatMap(batch => batch.changes).find(change => change.kind === 'deleted');
    expect(deleted).toMatchObject({ relativePath: 'session.ts', verified: true });
    expect(deleted?.previousFingerprint?.hash).toBe(modified?.fingerprint?.hash);

    const deliveredBeforeClose = batches.length;
    await watcher.close({ flush: false });
    expect(watcher.health()).toMatchObject({ lifecycle: 'stopped', ready: false });
    await writeFile(join(root, 'after-close.ts'), 'export const ignored = true;\n', 'utf8');
    await new Promise(resolvePromise => setTimeout(resolvePromise, 250));
    expect(batches).toHaveLength(deliveredBeforeClose);
    watchers.splice(watchers.indexOf(watcher), 1);
  });

  it('debounces a burst into one ordered batch', async () => {
    const root = await makeTemporaryDirectory('code-search-debounce-');
    temporaryDirectories.push(root);
    const batches: WatchBatch[] = [];
    const watcher = await CodebaseWatcher.start(root, {
      debounceMs: 100,
      maxWaitMs: 500,
      awaitWriteFinishMs: 50,
      usePolling: true,
      pollingIntervalMs: 50,
      verifyPath: fingerprint,
      onBatch: batch => {
        batches.push(batch);
      },
      logger: silentLogger
    });
    watchers.push(watcher);
    await waitUntil(() => watcher.health().ready);

    await Promise.all([
      writeFile(join(root, 'c.ts'), 'export const c = 3;\n', 'utf8'),
      writeFile(join(root, 'a.ts'), 'export const a = 1;\n', 'utf8'),
      writeFile(join(root, 'b.ts'), 'export const b = 2;\n', 'utf8')
    ]);
    await waitUntil(() => batches.some(batch => batch.changes.length === 3));

    expect(batches).toHaveLength(1);
    expect(batches[0]?.changes.map(change => change.relativePath)).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(batches[0]).toMatchObject({
      sequence: 1,
      requiresFullReconcile: false,
      reasons: []
    });
  });
});
