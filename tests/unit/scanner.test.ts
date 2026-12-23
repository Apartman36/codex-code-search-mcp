import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scanCodebase } from '../../src/scanning/scanner.js';

let root = '';

async function put(relativePath: string, content: string | Buffer): Promise<void> {
  const target = join(root, ...relativePath.split('/'));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'code-search-scan-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('scanCodebase', () => {
  it('honors layered ignore rules and skips secrets, binaries, large files, and minified content', async () => {
    await put('.gitignore', 'ignored.ts\n*.root-ignore\n');
    await put('.code-search-ignore', 'private/**\n');
    await put('nested/.gitignore', '*.tmp\n!keep.tmp\n');
    await put('b.ts', 'export const b = 2;\n');
    await put('a.ts', 'export const a = 1;\n');
    await put('tests/auth.test.ts', 'export const tested = true;\n');
    await put('ignored.ts', 'export const ignored = true;\n');
    await put('hidden.root-ignore', 'ignored\n');
    await put('nested/drop.tmp', 'drop\n');
    await put('nested/keep.tmp', 'keep\n');
    await put('private/credential.ts', 'export const value = "not-indexed";\n');
    await put('.env', 'DUMMY=never-index\n');
    await put('node_modules/pkg/index.js', 'module.exports = 1;\n');
    await put('binary.dat', Buffer.from([0, 1, 2, 3, 255]));
    await put('late-binary.dat', Buffer.concat([Buffer.alloc(9_000, 65), Buffer.from([0]), Buffer.from('tail')]));
    await put('certificate.pem', 'test-only-certificate\n');
    await put('server.key', 'test-only-key\n');
    await put('compact.js', 'x'.repeat(2_001));
    await put('too-large.txt', 'y'.repeat(20_000));
    await put('bundle.min.js', 'z'.repeat(100));

    const result = await scanCodebase(root, { maxFileBytes: 16_384 });
    const paths = result.files.map(file => file.relativePath);

    expect(paths).toEqual([...paths].sort((left, right) => left.localeCompare(right, 'en')));
    expect(paths).toEqual(expect.arrayContaining(['a.ts', 'b.ts', 'nested/keep.tmp', 'tests/auth.test.ts']));
    for (const excluded of [
      '.env',
      'certificate.pem',
      'late-binary.dat',
      'server.key',
      'binary.dat',
      'bundle.min.js',
      'compact.js',
      'hidden.root-ignore',
      'ignored.ts',
      'nested/drop.tmp',
      'node_modules/pkg/index.js',
      'private/credential.ts',
      'too-large.txt'
    ]) {
      expect(paths, `${excluded} must not be indexed`).not.toContain(excluded);
    }
    expect(result.files.find(file => file.relativePath === 'tests/auth.test.ts')?.isTest).toBe(true);
    expect(result.files.find(file => file.relativePath === 'a.ts')).toMatchObject({
      language: 'typescript',
      pathKey: process.platform === 'win32' ? 'a.ts' : 'a.ts'
    });
    expect(result.stats).toMatchObject({
      skippedBinary: 2,
      skippedLarge: 1,
      skippedMinified: 1
    });
    expect(result.stats.skippedIgnored).toBeGreaterThanOrEqual(7);
    expect(result.stats.indexedFiles).toBe(result.files.length);
  });

  it('applies include and exclude globs before reading content', async () => {
    await put('src/keep.ts', 'export const keep = true;\n');
    await put('src/drop.test.ts', 'export const drop = true;\n');
    await put('src/other.py', 'value = True\n');

    const result = await scanCodebase(root, {
      maxFileBytes: 4_096,
      include: ['**/*.ts'],
      exclude: ['**/*.test.ts']
    });

    expect(result.files.map(file => file.relativePath)).toEqual(['src/keep.ts']);
    expect(result.stats.visitedFiles).toBe(3);
    expect(result.stats.skippedIgnored).toBe(2);
  });

  it('does not let .code-search-ignore unignore a .gitignore-protected path', async () => {
    await put('.gitignore', 'private.ts\n');
    await put('.code-search-ignore', '!private.ts\n');
    await put('private.ts', 'export const mustStayPrivate = true;\n');
    await put('public.ts', 'export const visible = true;\n');

    const result = await scanCodebase(root, { maxFileBytes: 4_096 });

    expect(result.files.map(file => file.relativePath)).toContain('public.ts');
    expect(result.files.map(file => file.relativePath)).not.toContain('private.ts');
  });

  it('fails closed when an ignore control file cannot be read', async () => {
    await mkdir(join(root, '.gitignore'));
    await put('private.ts', 'export const mustStayPrivate = true;\n');

    await expect(scanCodebase(root, { maxFileBytes: 4_096 })).rejects.toThrow();
  });

  it('excludes configured data and model roots even when their names are custom', async () => {
    await put('src/keep.ts', 'export const keep = true;\n');
    await put('private-index-state/rows.ts', 'export const indexedData = false;\n');
    await put('downloaded-model-bundle/config.ts', 'export const modelData = false;\n');

    const result = await scanCodebase(root, {
      maxFileBytes: 4_096,
      excludedAbsoluteRoots: [
        join(root, 'private-index-state'),
        join(root, 'downloaded-model-bundle')
      ]
    });

    expect(result.files.map(file => file.relativePath)).toEqual(['src/keep.ts']);
    expect(result.stats.skippedIgnored).toBe(2);
  });

  it('fails closed when aggregate file or accepted-source-byte limits are exceeded', async () => {
    await put('one.ts', 'export const one = 1;\n');
    await put('two.ts', 'export const two = 2;\n');

    await expect(scanCodebase(root, { maxFileBytes: 4_096, maxFiles: 1 })).rejects.toThrow(/file scan limit/iu);
    await expect(scanCodebase(root, {
      maxFileBytes: 4_096,
      maxTotalSourceBytes: 10
    })).rejects.toThrow(/source limit/iu);
  });

  it('is deterministic across repeated scans of unchanged files', async () => {
    await put('zeta.py', 'def zeta():\n    return 1\n');
    await put('alpha.ts', 'export function alpha() { return 1; }\n');
    await put('docs/café.md', '# Café\nUnicode path.\n');

    const first = await scanCodebase(root, { maxFileBytes: 4_096 });
    const second = await scanCodebase(root, { maxFileBytes: 4_096 });
    const identity = (value: typeof first) =>
      value.files.map(file => ({
        relativePath: file.relativePath,
        pathKey: file.pathKey,
        language: file.language,
        fileHash: file.fileHash,
        size: file.size,
        isTest: file.isTest
      }));

    expect(identity(second)).toEqual(identity(first));
    expect(second.stats).toEqual(first.stats);
  });

  it('does not follow directory symlinks when symlink creation is available', async context => {
    const external = await mkdtemp(join(tmpdir(), 'code-search-scan-external-'));
    try {
      await writeFile(join(external, 'outside.ts'), 'export const outside = true;\n');
      try {
        await symlink(external, join(root, 'external-link'), process.platform === 'win32' ? 'junction' : 'dir');
      } catch (error) {
        if (['EPERM', 'EACCES', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          context.skip();
          return;
        }
        throw error;
      }
      await put('inside.ts', 'export const inside = true;\n');

      const result = await scanCodebase(root, { maxFileBytes: 4_096 });

      expect(result.files.map(file => file.relativePath)).toEqual(['inside.ts']);
      expect(result.stats.skippedSymlink).toBe(1);
    } finally {
      await rm(external, { recursive: true, force: true });
    }
  });

  it('observes an already-aborted scan signal', async () => {
    await put('file.ts', 'export const value = true;\n');
    const controller = new AbortController();
    controller.abort(new Error('unit cancellation'));

    await expect(
      scanCodebase(root, { maxFileBytes: 4_096, signal: controller.signal })
    ).rejects.toThrow('unit cancellation');
  });

  it('handles files with over 130,000 short lines without call-stack overflow', async () => {
    const manyLines = 'a=1\n'.repeat(135_000);
    await put('many-lines.py', manyLines);

    const result = await scanCodebase(root, { maxFileBytes: 1_048_576 });

    expect(result.files.map(file => file.relativePath)).toEqual(['many-lines.py']);
    expect(result.stats.skippedUnreadable).toBe(0);
    expect(result.stats.skippedMinified).toBe(0);
  });

  it('excludes directories starting with double-dots inside excludedAbsoluteRoots', async () => {
    await put('src/keep.ts', 'export const keep = true;\n');
    await put('custom-root/..hidden-cache/skip.ts', 'export const skip = true;\n');

    const result = await scanCodebase(root, {
      maxFileBytes: 4_096,
      excludedAbsoluteRoots: [join(root, 'custom-root')]
    });

    expect(result.files.map(file => file.relativePath)).toEqual(['src/keep.ts']);
  });
});
