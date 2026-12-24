import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

interface ToolResultLike {
  content: readonly unknown[];
  isError?: boolean | undefined;
}

function toolValue(result: ToolResultLike): unknown {
  const block = result.content[0];
  if (
    typeof block !== 'object' ||
    block === null ||
    !('type' in block) ||
    block.type !== 'text' ||
    !('text' in block) ||
    typeof block.text !== 'string'
  ) {
    throw new Error('Expected an MCP text result.');
  }
  if (result.isError === true) throw new Error(block.text);
  return JSON.parse(block.text) as unknown;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected an object-shaped tool result.');
  }
  return value as Record<string, unknown>;
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error('Expected an array-shaped tool result.');
  return value.map(record);
}

async function call(
  client: Client,
  name: string,
  argumentsValue: Record<string, unknown>
): Promise<unknown> {
  return toolValue(await client.callTool({ name, arguments: argumentsValue }));
}

function childEnvironment(temporary: string): Record<string, string> {
  return {
    ...getDefaultEnvironment(),
    CODE_SEARCH_DATA_DIR: join(temporary, 'data'),
    CODE_SEARCH_MODEL_CACHE_DIR: join(temporary, 'models'),
    CODE_SEARCH_LOG_LEVEL: 'error',
    CODE_SEARCH_MAX_RESPONSE_CHARS: '500000',
    CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION: 'deny',
    CODE_SEARCH_WATCHER_ENABLED: 'false',
    OPENROUTER_API_KEY: 'not-used-by-e2e',
    openrouter_api_key: 'not-used-by-e2e'
  };
}

describe('built distribution package acceptance', () => {
  beforeAll(async () => {
    await execFileAsync(
      process.execPath,
      [resolve('node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json'],
      { cwd: resolve('.'), env: getDefaultEnvironment(), encoding: 'utf8' }
    );
  }, 30_000);

  it('runs the complete lexical MCP lifecycle over dist stdio without contaminating protocol stdout', async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'code-search-dist-e2e-'));
    const fixtureRoot = join(temporary, 'Project Ω with spaces');
    const relativeSourcePath = 'src/Ünicode Session.ts';
    const sourcePath = join(fixtureRoot, relativeSourcePath);
    await mkdir(dirname(sourcePath), { recursive: true });
    await writeFile(
      sourcePath,
      [
        'export interface SessionState { userId: string; restored: boolean; }',
        '',
        'export function restoreUnicodeSession(userId: string): SessionState {',
        '  const lexicalPackageSessionRestoreMarker = "lexical package session restore marker";',
        '  void lexicalPackageSessionRestoreMarker;',
        '  return { userId, restored: true };',
        '}'
      ].join('\r\n') + '\r\n',
      'utf8'
    );
    await writeFile(
      join(fixtureRoot, 'README.md'),
      '# Package fixture\r\n\r\nLexical MCP distribution acceptance.\r\n',
      'utf8'
    );

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve('dist/server.js')],
      cwd: resolve('.'),
      env: childEnvironment(temporary),
      stderr: 'pipe'
    });
    const client = new Client({ name: 'codex-code-search-dist-e2e', version: '1.0.0' });
    let connected = false;
    try {
      await client.connect(transport);
      connected = true;

      const invalid = await client.callTool({
        name: 'search_code',
        arguments: { query: '', unexpected: true }
      });
      expect(invalid.isError).toBe(true);
      const invalidContent = invalid.content[0];
      if (invalidContent?.type !== 'text') throw new Error('Expected a text validation error.');
      expect(invalidContent.text).toMatch(/input validation|invalid arguments/iu);

      const initiallyListed = record(await call(client, 'list_codebases', {}));
      expect(records(initiallyListed.codebases)).toEqual([]);

      const indexed = record(await call(client, 'index_codebase', {
        path: fixtureRoot,
        name: 'dist-package-flow',
        embeddingProvider: 'openrouter',
        allowRemoteSourceTransmission: false,
        includeGitHistory: false
      }));
      expect(indexed.fileCount).toBe(2);
      expect(indexed.degraded).toBe(true);
      expect(record(indexed.scan)).toMatchObject({ added: 2 });
      const codebase = record(indexed.codebase);
      const codebaseId = String(codebase.id);
      expect(codebase).toMatchObject({ name: 'dist-package-flow' });

      const listed = record(await call(client, 'list_codebases', {}));
      expect(records(listed.codebases)).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: codebaseId,
          name: 'dist-package-flow',
          active: true,
          lexicalIndex: true
        })
      ]));

      const status = record(await call(client, 'index_status', {
        codebase: 'dist-package-flow',
        checkProviders: false
      }));
      const statusEntry = records(status.codebases)[0];
      expect(record(statusEntry?.codebase).id).toBe(codebaseId);
      expect(record(statusEntry?.storage).lexicalIndexReady).toBe(true);

      const searched = record(await call(client, 'search_code', {
        query: 'lexical package session restore marker',
        codebase: 'dist-package-flow',
        includeContent: true,
        rerank: 'off',
        limit: 8
      }));
      expect(searched.degraded).toBe(true);
      const searchResults = records(searched.results);
      const sourceResult = searchResults.find(result => result.relativePath === relativeSourcePath);
      expect(sourceResult).toBeDefined();
      if (sourceResult === undefined) throw new Error('Expected source search result was absent.');
      const chunkId = String(sourceResult.chunkId);
      expect(chunkId).toMatch(/^[0-9a-f]{64}$/u);

      const symbols = record(await call(client, 'search_symbol', {
        query: 'restoreUnicodeSession',
        codebase: 'dist-package-flow',
        includeTests: true,
        limit: 8
      }));
      expect(records(symbols.results)).toEqual(expect.arrayContaining([
        expect.objectContaining({
          relativePath: relativeSourcePath,
          symbol: 'restoreUnicodeSession',
          symbolMatchKind: 'definition'
        })
      ]));

      const chunk = record(await call(client, 'get_chunk', {
        chunkId,
        codebase: 'dist-package-flow'
      }));
      expect(chunk).toMatchObject({ id: chunkId, relativePath: relativeSourcePath });

      const context = records(await call(client, 'get_context', {
        chunkId,
        codebase: 'dist-package-flow',
        before: 1,
        after: 1
      }));
      expect(context.some(candidate => candidate.id === chunkId)).toBe(true);
      expect(context.every(candidate => candidate.relativePath === relativeSourcePath)).toBe(true);

      const requestedPath = process.platform === 'win32'
        ? 'SRC/ÜNICODE SESSION.TS'
        : relativeSourcePath;
      const file = record(await call(client, 'get_file', {
        codebase: 'dist-package-flow',
        relativePath: requestedPath,
        startLine: 1,
        endLine: 7
      }));
      expect(file).toMatchObject({
        relativePath: relativeSourcePath,
        startLine: 1,
        endLine: 7,
        stale: false
      });
      expect(String(file.content)).toContain('restoreUnicodeSession');

      await appendFile(
        sourcePath,
        [
          '',
          'export function packageUpdateMarker(): string {',
          '  return "dist package update marker";',
          '}',
          ''
        ].join('\r\n'),
        'utf8'
      );
      const updated = record(await call(client, 'update_index', {
        codebase: 'dist-package-flow',
        allowRemoteSourceTransmission: false
      }));
      expect(updated.scan).toMatchObject({ modified: 1, added: 0, deleted: 0 });
      expect(updated.generation).not.toBe(indexed.generation);

      const updateSearch = record(await call(client, 'search_code', {
        query: 'dist package update marker',
        codebase: 'dist-package-flow',
        rerank: 'off',
        limit: 5
      }));
      expect(records(updateSearch.results)[0]).toMatchObject({ relativePath: relativeSourcePath });

      const cleared = record(await call(client, 'clear_index', {
        codebaseName: 'dist-package-flow',
        allIndexes: true
      }));
      expect(cleared).toMatchObject({
        codebaseId,
        codebaseName: 'dist-package-flow',
        deletedAll: true,
        activeIndex: null
      });
      const afterClear = record(await call(client, 'list_codebases', {}));
      expect(records(afterClear.codebases)).toEqual([]);

      const cancellationRoot = join(temporary, 'Cancellation fixture');
      await mkdir(cancellationRoot, { recursive: true });
      await Promise.all(Array.from({ length: 600 }, async (_, index) => {
        await writeFile(
          join(cancellationRoot, 'cancel-' + String(index).padStart(4, '0') + '.ts'),
          'export const cancellationMarker' + String(index) + ' = "cancel-me";\n',
          'utf8'
        );
      }));
      const controller = new AbortController();
      const pending = client.callTool(
        {
          name: 'index_codebase',
          arguments: {
            path: cancellationRoot,
            name: 'cancelled-dist-flow',
            embeddingProvider: 'openrouter',
            allowRemoteSourceTransmission: false,
            includeGitHistory: false
          }
        },
        { signal: controller.signal }
      );
      const abortTimer = setTimeout(() => {
        controller.abort(new Error('E2E cancellation request.'));
      }, 10);
      await expect(pending).rejects.toThrow();
      clearTimeout(abortTimer);
      await new Promise(resolvePromise => setTimeout(resolvePromise, 200));
      const afterCancellation = record(await call(client, 'list_codebases', {}));
      expect(records(afterCancellation.codebases).some(entry => entry.name === 'cancelled-dist-flow')).toBe(false);
    } finally {
      if (connected) await client.close().catch(() => undefined);
      else await transport.close().catch(() => undefined);
      await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 120_000);

  it('executes the built CLI directly and through a filesystem symlink', async () => {
    const direct = await execFileAsync(
      process.execPath,
      [resolve('dist/cli/main.js'), '--version'],
      { cwd: resolve('.'), env: getDefaultEnvironment(), encoding: 'utf8' }
    );
    expect(String(direct.stdout).trim()).toBe('1.0.0');
    expect(String(direct.stderr)).toBe('');

    const temporary = await mkdtemp(join(tmpdir(), 'code-search-bin-link-'));
    const linkedEntry = join(temporary, 'codex-code-search-mcp.mjs');
    try {
      try {
        await symlink(resolve('dist/cli/main.js'), linkedEntry, 'file');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) return;
        throw error;
      }
      const linked = await execFileAsync(
        process.execPath,
        [linkedEntry, '--version'],
        { cwd: resolve('.'), env: getDefaultEnvironment(), encoding: 'utf8' }
      );
      expect(String(linked.stdout).trim()).toBe('1.0.0');
      expect(String(linked.stderr)).toBe('');
    } finally {
      await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });
});
