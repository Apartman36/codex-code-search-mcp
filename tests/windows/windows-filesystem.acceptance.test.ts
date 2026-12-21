import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanCodebase } from '../../src/scanning/scanner.js';
import { relativePathKey } from '../../src/security/paths.js';
import { WriterLock } from '../../src/storage/writer-lock.js';
import { sha256 } from '../../src/utils/hash.js';
import { CodebaseWatcher } from '../../src/watcher/codebase-watcher.js';
import type {
  WatchBatch,
  WatchPathFingerprint,
  WatchVerificationRequest
} from '../../src/watcher/types.js';
import { silentLogger, waitUntil } from '../integration/helpers.js';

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

describe.skipIf(process.platform !== 'win32')('Windows filesystem acceptance', () => {
  const temporaryDirectories: string[] = [];
  const watchers: CodebaseWatcher[] = [];

  afterEach(async () => {
    await Promise.all(watchers.splice(0).map(watcher => watcher.close({ flush: false })));
    await Promise.all(temporaryDirectories.splice(0).map(path =>
      rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    ));
  });

  it('scans spaces, Unicode, CRLF, case-folded lookup keys, and a source path longer than MAX_PATH', async () => {
    const root = await mkdtemp(join(tmpdir(), 'code search Ω windows '));
    temporaryDirectories.push(root);
    const unicodeRelativePath = 'Source Folder/Ünicode CRLF.ts';
    const unicodePath = join(root, unicodeRelativePath);
    await mkdir(join(root, 'Source Folder'), { recursive: true });
    await writeFile(
      unicodePath,
      [
        'export function restoreWindowsSession(): string {',
        '  return "windows-unicode-crlf";',
        '}',
        ''
      ].join('\r\n'),
      'utf8'
    );

    let longDirectory = join(root, 'long source path');
    let segment = 0;
    while (join(longDirectory, 'LongWindowsSource.ts').length <= 275) {
      longDirectory = join(longDirectory, 'segment-' + String(segment).padStart(2, '0') + '-abcdefgh');
      segment += 1;
    }
    await mkdir(longDirectory, { recursive: true });
    const longSourcePath = join(longDirectory, 'LongWindowsSource.ts');
    await writeFile(
      longSourcePath,
      'export const longWindowsSourcePathMarker = "long-windows-source-path";\r\n',
      'utf8'
    );
    expect(longSourcePath.length).toBeGreaterThan(260);

    const scan = await scanCodebase(root, {
      maxFileBytes: 64 * 1024,
      maxFiles: 20,
      maxTotalSourceBytes: 1024 * 1024
    });
    expect(scan.files).toHaveLength(2);
    const unicode = scan.files.find(file => file.relativePath === unicodeRelativePath);
    expect(unicode).toBeDefined();
    expect(unicode?.content).toContain('\r\n');
    expect(unicode?.pathKey).toBe(relativePathKey('SOURCE FOLDER/ÜNICODE CRLF.TS'));
    const canonicalLongSourcePath = await realpath(longSourcePath);
    expect(scan.files.some(file => file.absolutePath === canonicalLongSourcePath)).toBe(true);
  });

  it('coalesces an NTFS rename with spaces and Unicode into one verified rename', async () => {
    const root = await mkdtemp(join(tmpdir(), 'code search rename Ω '));
    temporaryDirectories.push(root);
    const known = new Map<string, WatchPathFingerprint>();
    const batches: WatchBatch[] = [];
    const watcher = await CodebaseWatcher.start(root, {
      debounceMs: 75,
      maxWaitMs: 500,
      awaitWriteFinishMs: 75,
      usePolling: true,
      pollingIntervalMs: 50,
      verifyPath: fingerprint,
      knownFingerprint: relativePath => known.get(relativePath),
      onBatch: batch => {
        batches.push(batch);
        for (const change of batch.changes) {
          if (change.kind === 'deleted') known.delete(change.relativePath);
          else if (change.kind === 'renamed') {
            if (change.previousRelativePath !== undefined) known.delete(change.previousRelativePath);
            if (change.fingerprint !== undefined) known.set(change.relativePath, change.fingerprint);
          } else if (change.fingerprint !== undefined) {
            known.set(change.relativePath, change.fingerprint);
          }
        }
      },
      logger: silentLogger
    });
    watchers.push(watcher);
    await waitUntil(() => watcher.health().ready);

    const beforeName = 'Before Ω Session.ts';
    const afterName = 'After Ω Session.ts';
    await writeFile(join(root, beforeName), 'export const renameMarker = "same-content";\r\n', 'utf8');
    await waitUntil(() => batches.some(batch =>
      batch.changes.some(change => change.kind === 'added' && change.relativePath === beforeName)
    ));
    batches.length = 0;

    await rename(join(root, beforeName), join(root, afterName));
    await waitUntil(() => batches.some(batch =>
      batch.changes.some(change => change.kind === 'renamed')
    ));
    const renamed = batches.flatMap(batch => batch.changes).find(change => change.kind === 'renamed');
    expect(renamed).toMatchObject({
      previousRelativePath: beforeName,
      relativePath: afterName,
      verified: true
    });
    expect(renamed?.previousFingerprint?.hash).toBe(renamed?.fingerprint?.hash);
  });

  it('serializes two process-lock clients contending for the same Windows data directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'code search lock Ω '));
    temporaryDirectories.push(root);
    const firstLock = new WriterLock({ rootDir: root, staleMs: 10_000 });
    const secondLock = new WriterLock({ rootDir: root, staleMs: 10_000 });
    const order: string[] = [];

    let markFirstEntered!: () => void;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>(resolvePromise => {
      markFirstEntered = resolvePromise;
    });
    const firstGate = new Promise<void>(resolvePromise => {
      releaseFirst = resolvePromise;
    });
    const first = firstLock.run(async () => {
      order.push('first-enter');
      markFirstEntered();
      await firstGate;
      order.push('first-exit');
    });
    await firstEntered;

    let secondEntered = false;
    const second = secondLock.run(async () => {
      secondEntered = true;
      order.push('second-enter');
    });
    await new Promise(resolvePromise => setTimeout(resolvePromise, 150));
    expect(secondEntered).toBe(false);

    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['first-enter', 'first-exit', 'second-enter']);
  });
});
