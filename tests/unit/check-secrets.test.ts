import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkRepositoryForSecrets,
  sanitizeFindingPath
} from '../../scripts/check-secrets.js';
import { assertGitSucceeded, runGit } from '../../src/git/process.js';

const temporaryDirectories: string[] = [];

async function temporaryRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'code-search-secret-gate-'));
  temporaryDirectories.push(root);
  const result = await runGit({ cwd: root, args: ['init', '--quiet'], maxOutputBytes: 1024 * 1024 });
  assertGitSucceeded(result, 'Test repository initialization');
  return root;
}

async function gitAdd(root: string, path: string): Promise<void> {
  const result = await runGit({
    cwd: root,
    args: ['add', '--', path],
    maxOutputBytes: 1024 * 1024
  });
  assertGitSucceeded(result, 'Test file staging');
}

function syntheticSecret(): string {
  return ['sk-or-v1-', 'A'.repeat(24)].join('');
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('secret commit gate', () => {
  it('scans the exact staged blob instead of the tracked working-tree file', async () => {
    const root = await temporaryRepository();
    const path = 'tracked.txt';
    const fullPath = join(root, path);
    const secret = syntheticSecret();
    await writeFile(fullPath, 'safe staged content\n', 'utf8');
    await gitAdd(root, path);
    await writeFile(fullPath, `working tree only: ${secret}\n`, 'utf8');

    const safeStage = await checkRepositoryForSecrets(root);
    expect(safeStage.findings).toEqual([]);

    await gitAdd(root, path);
    await writeFile(fullPath, 'safe working-tree replacement\n', 'utf8');
    const unsafeStage = await checkRepositoryForSecrets(root);

    expect(unsafeStage.findings).toEqual([
      { path, kinds: ['openrouter-key'], source: 'index' }
    ]);
  });

  it('also scans relevant untracked working-tree files', async () => {
    const root = await temporaryRepository();
    const path = 'untracked.txt';
    await writeFile(join(root, path), `untracked: ${syntheticSecret()}\n`, 'utf8');

    const result = await checkRepositoryForSecrets(root);

    expect(result.findings).toEqual([
      { path, kinds: ['openrouter-key'], source: 'untracked' }
    ]);
  });

  it('blocks additional high-confidence token and private-key forms', async () => {
    const root = await temporaryRepository();
    const tokenPath = 'package-token.txt';
    const keyPath = 'private-key.txt';
    await writeFile(join(root, tokenPath), ['npm_', 'A'.repeat(24)].join(''), 'utf8');
    await writeFile(
      join(root, keyPath),
      ['-----BEGIN ' + 'PRIVATE KEY-----', 'TEST_ONLY_BODY', '-----END ' + 'PRIVATE KEY-----'].join('\n'),
      'utf8'
    );

    const result = await checkRepositoryForSecrets(root);

    expect(result.findings).toEqual([
      { path: tokenPath, kinds: ['npm-token'], source: 'untracked' },
      { path: keyPath, kinds: ['private-key-block'], source: 'untracked' }
    ]);
  });

  it('redacts secret-like filename text, control characters, and long suffixes', () => {
    const secret = syntheticSecret();
    const display = sanitizeFindingPath(`bad\n${secret}\t${'x'.repeat(300)}`);

    expect(display).not.toContain(secret);
    expect(display).not.toMatch(/[\r\n\t]/u);
    expect(display.length).toBeLessThanOrEqual(241);
  });
});
