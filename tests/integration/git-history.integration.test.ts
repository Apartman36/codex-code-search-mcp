import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { collectGitHistory } from '../../src/git/history.js';
import { runGit } from '../../src/git/process.js';
import { IndexingService } from '../../src/indexing/indexer.js';
import { SearchService } from '../../src/search/search-service.js';
import { LanceGenerationStore } from '../../src/storage/lance-store.js';
import {
  makeAppConfig,
  makeTemporaryDirectory,
  removeTemporaryDirectory,
  silentLogger
} from './helpers.js';

const execFileAsync = promisify(execFile);

async function git(root: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync('git', args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024
  });
  return result.stdout;
}

describe('Git history collection integration', () => {
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map(removeTemporaryDirectory));
  });

  it('collects bounded redacted records and advances an incremental cursor', async () => {
    const repository = await makeTemporaryDirectory('code-search-git-');
    temporaryDirectories.push(repository);
    await git(repository, 'init', '-b', 'main');
    await git(repository, 'config', 'user.name', 'Integration Author');
    await git(repository, 'config', 'user.email', 'integration@example.test');
    await mkdir(join(repository, 'src'), { recursive: true });

    const syntheticCredential = ['sk', 'or', 'v1', 'INTEGRATIONONLY0123456789'].join('-');
    await writeFile(
      join(repository, 'src', 'auth.ts'),
      `export const temporaryCredential = '${syntheticCredential}';\n`,
      'utf8'
    );
    await git(repository, 'add', '--', 'src/auth.ts');
    await git(
      repository,
      'commit',
      '-m',
      'feat(auth): add credential parsing',
      '-m',
      `temporary integration credential ${syntheticCredential}`
    );

    const initial = await collectGitHistory(repository, {
      codebaseId: 'git-integration-codebase',
      includeAuthorName: true,
      includeAuthorEmail: false,
      maxCommits: 10
    });
    expect(initial).toMatchObject({
      mode: 'rebuild',
      truncated: false,
      remoteEmbeddingsUsed: false,
      stats: {
        enumeratedCommits: 1,
        indexedCommits: 1,
        redactedCommits: 1
      }
    });
    expect(initial.cursor.lastCommit).toBe(initial.head);
    expect(initial.cursor.scopeId).toBe(initial.scopeId);
    const first = initial.records[0];
    expect(first).toBeDefined();
    expect(first).toMatchObject({
      authorName: 'Integration Author',
      authorEmail: '<redacted:author-email>',
      commitType: 'feat'
    });
    expect(first?.changedPaths).toContain('src/auth.ts');
    const serializedInitial = JSON.stringify(initial);
    expect(serializedInitial).not.toContain(syntheticCredential);
    expect(serializedInitial).toContain('<redacted:openrouter-key>');

    await writeFile(
      join(repository, 'src', 'auth.ts'),
      'export function validateSession(value: string): boolean { return value.length > 0; }\n',
      'utf8'
    );
    await git(repository, 'add', '--', 'src/auth.ts');
    await git(repository, 'commit', '-m', 'fix(auth): validate restored sessions');

    const incremental = await collectGitHistory(repository, {
      codebaseId: 'git-integration-codebase',
      cursor: initial.cursor,
      includeAuthorName: true,
      includeAuthorEmail: false,
      maxCommits: 10
    });
    expect(incremental.mode).toBe('incremental');
    expect(incremental.records).toHaveLength(1);
    expect(incremental.records[0]?.subject).toBe('fix(auth): validate restored sessions');
    expect(incremental.records[0]?.sha).not.toBe(first?.sha);
    expect(incremental.cursor.lastCommit).toBe(incremental.head);

    const unchanged = await collectGitHistory(repository, {
      codebaseId: 'git-integration-codebase',
      cursor: incremental.cursor
    });
    expect(unchanged.mode).toBe('unchanged');
    expect(unchanged.records).toEqual([]);
    expect(unchanged.stats.indexedCommits).toBe(0);

    const config = makeAppConfig(join(repository, 'private-index-state'), join(repository, 'missing-model'));
    const store = new LanceGenerationStore({ dataDir: config.dataDir }, silentLogger);
    await store.initialize();
    const indexing = new IndexingService(store, config, silentLogger);
    const search = new SearchService(store, config, silentLogger);
    const indexed = await indexing.indexCodebase({
      path: repository,
      name: 'git-history-fixture',
      embeddingProvider: 'openrouter',
      allowRemoteSourceTransmission: false,
      includeGitHistory: true
    });
    expect(indexed.manifest.git).toMatchObject({ enabled: true, commitCount: 2 });
    expect(indexed.manifest.git.cursor?.lastCommit).toBe(incremental.head);
    expect((await search.searchGitHistory({
      query: 'validate restored sessions',
      codebase: indexed.manifest.codebase.id,
      limit: 5
    }))[0]?.subject).toBe('fix(auth): validate restored sessions');

    await writeFile(
      join(repository, 'src', 'auth.ts'),
      'export function validateSession(value: string): boolean { return value.trim().length > 0; }\n',
      'utf8'
    );
    await git(repository, 'add', '--', 'src/auth.ts');
    await git(repository, 'commit', '-m', 'perf(auth): trim session input once');

    const updated = await indexing.updateIndex({ codebaseId: indexed.manifest.codebase.id });
    expect(updated.manifest.git.commitCount).toBe(3);
    const storedHistory = await store.readAllGitHistory(indexed.manifest.codebase.id);
    expect(storedHistory.map(record => record.subject)).toEqual(expect.arrayContaining([
      'feat(auth): add credential parsing',
      'fix(auth): validate restored sessions',
      'perf(auth): trim session input once'
    ]));
  });

  it.skipIf(process.platform !== 'win32')('does not execute a repository-local git.exe from Windows PATH', async () => {
    const repository = await makeTemporaryDirectory('code-search-git-hijack-');
    temporaryDirectories.push(repository);
    await writeFile(join(repository, 'git.exe'), 'not a real executable\n', 'utf8');
    const originalPath = process.env.PATH ?? '';
    process.env.PATH = `${repository};${originalPath}`;
    try {
      const result = await runGit({ cwd: repository, args: ['--version'] });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toMatch(/^git version /u);
    } finally {
      process.env.PATH = originalPath;
    }
  });
});
