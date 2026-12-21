import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { describe, expect, it } from 'vitest';
import { APP_NAME, MCP_INSTRUCTIONS } from '../../src/constants.js';

const EXPECTED_TOOLS = [
  'list_codebases',
  'index_codebase',
  'update_index',
  'search_code',
  'search_symbol',
  'search_git_history',
  'get_chunk',
  'get_context',
  'get_file',
  'index_status',
  'prepare_local_fallback',
  'clear_index'
] as const;

describe('MCP stdio server', () => {
  it('initializes through modern v2 stdio, discovers tools, and bounds valid JSON responses', async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'code-search-mcp-e2e-'));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        '--import',
        './scripts/node-preload.mjs',
        '--import',
        'tsx',
        'src/server.ts'
      ],
      cwd: resolve('.'),
      env: {
        ...getDefaultEnvironment(),
        CODE_SEARCH_DATA_DIR: join(temporary, 'data'),
        CODE_SEARCH_MODEL_CACHE_DIR: join(temporary, 'models'),
        CODE_SEARCH_LOG_LEVEL: 'error',
        CODE_SEARCH_MAX_RESPONSE_CHARS: '120',
        CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION: 'deny',
        CODE_SEARCH_WATCHER_ENABLED: 'false',
        OPENROUTER_API_KEY: 'not-used-by-e2e',
        openrouter_api_key: 'not-used-by-e2e'
      },
      stderr: 'pipe'
    });
    const client = new Client({ name: 'codex-code-search-e2e', version: '1.0.0' });
    let connected = false;
    try {
      await client.connect(transport);
      connected = true;
      expect(client.getServerVersion()).toMatchObject({ name: APP_NAME });
      expect(client.getServerCapabilities()).toMatchObject({ tools: {} });
      expect(client.getInstructions()).toBe(MCP_INSTRUCTIONS);
      expect(MCP_INSTRUCTIONS.length).toBeLessThanOrEqual(512);

      const discovered = await client.listTools();
      expect(discovered.tools.map(tool => tool.name)).toEqual(EXPECTED_TOOLS);
      expect(discovered.tools.find(tool => tool.name === 'search_code')?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      });
      expect(discovered.tools.find(tool => tool.name === 'index_codebase')?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      });
      expect(discovered.tools.find(tool => tool.name === 'clear_index')?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      });

      const bounded = await client.callTool({
        name: 'get_chunk',
        arguments: { chunkId: 'x'.repeat(256) }
      });
      expect(bounded.isError).toBe(true);
      const content = bounded.content[0];
      if (content?.type !== 'text') throw new Error('Expected an MCP text result.');
      expect(content.text.length).toBeLessThanOrEqual(120);
      expect(() => JSON.parse(content.text) as unknown).not.toThrow();
      expect(JSON.parse(content.text) as unknown).toMatchObject({ truncated: true });
    } finally {
      if (connected) await client.close().catch(() => undefined);
      else await transport.close().catch(() => undefined);
      await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });
});
