import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import { APP_NAME, APP_VERSION, MAX_RESULT_LIMIT, MCP_INSTRUCTIONS } from '../constants.js';
import type { ApplicationServices } from './application.js';
import { exactCodebaseByName, indexStatus, listIndexedCodebases, summarizeIndexOperation } from './operations.js';
import { toolFailure, toolSuccess } from './response.js';

const codebaseSelector = z.string().trim().min(1).max(512);
const query = z.string().trim().min(1).max(4_096);
const resultLimit = z.number().int().min(1).max(MAX_RESULT_LIMIT).optional();
const pathFilter = z.string().trim().min(1).max(2_048).optional();
const language = z.string().trim().min(1).max(64).optional();
const remoteConsent = z
  .boolean()
  .default(false)
  .describe('Per-operation consent to send applicable query/source text to OpenRouter; the global policy must also be allow.');

const indexCodebaseSchema = z.object({
  path: z.string().trim().min(1).max(32_767),
  name: z.string().trim().min(1).max(128).optional(),
  embeddingProvider: z.enum(['local', 'openrouter']).default('local'),
  buildLocalFallback: z.boolean().default(false),
  includeGitHistory: z.boolean().default(false),
  allowRemoteSourceTransmission: remoteConsent,
  include: z.array(z.string().trim().min(1).max(2_048)).max(64).optional(),
  exclude: z.array(z.string().trim().min(1).max(2_048)).max(64).optional()
}).strict();

const updateIndexSchema = z.object({
  codebase: codebaseSelector,
  allowRemoteSourceTransmission: remoteConsent
}).strict();

const searchCodeSchema = z.object({
  query,
  codebase: codebaseSelector.optional(),
  limit: resultLimit,
  pathFilter,
  language,
  includeTests: z.boolean().default(true),
  includeContent: z.boolean().default(false),
  rerank: z.enum(['auto', 'off', 'on']).default('auto'),
  allowRemoteSourceTransmission: remoteConsent
}).strict();

const searchSymbolSchema = z.object({
  query: z.string().trim().min(1).max(256),
  codebase: codebaseSelector.optional(),
  limit: resultLimit,
  pathFilter,
  language,
  includeTests: z.boolean().default(true)
}).strict();

const searchGitSchema = z.object({
  query,
  codebase: codebaseSelector.optional(),
  limit: resultLimit,
  pathFilter,
  dateFrom: z.string().trim().min(1).max(64).optional(),
  dateTo: z.string().trim().min(1).max(64).optional(),
  author: z.string().trim().min(1).max(256).optional(),
  commitType: z.string().trim().min(1).max(64).optional()
}).strict();

const clearIndexSchema = z.object({
  codebaseName: z.string().trim().min(1).max(128)
    .describe('The exact indexed codebase name; stable IDs are deliberately not accepted for deletion.'),
  fingerprintId: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  allIndexes: z.boolean().default(false)
}).strict().superRefine((value, context) => {
  const exactFingerprint = value.fingerprintId !== undefined;
  if (exactFingerprint === value.allIndexes) {
    context.addIssue({
      code: 'custom',
      message: 'Specify exactly one of fingerprintId or allIndexes=true.'
    });
  }
});

async function result(app: ApplicationServices, operation: () => Promise<unknown>) {
  try {
    return toolSuccess(await operation(), app.config.maxResponseChars);
  } catch (error) {
    app.logger.warn('MCP tool call failed.', {
      error: error instanceof Error ? error.message : 'unknown failure'
    });
    return toolFailure(error, app.config.maxResponseChars);
  }
}

async function reconcileWatcher(app: ApplicationServices, codebaseId: string): Promise<void> {
  try {
    await app.watchers.reconcile(codebaseId);
  } catch (error) {
    app.logger.warn('Index succeeded but watcher attachment could not be refreshed.', {
      codebaseId,
      error: error instanceof Error ? error.message : 'watcher refresh failed'
    });
  }
}

export function createCodeSearchMcpServer(app: ApplicationServices): McpServer {
  const server = new McpServer(
    { name: APP_NAME, version: APP_VERSION },
    { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS }
  );

  server.registerTool(
    'list_codebases',
    {
      title: 'List indexed codebases',
      description: 'List active code indexes, roots, freshness, counts, and compatible vector fingerprints.',
      inputSchema: z.object({}).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async () => result(app, async () => listIndexedCodebases(app))
  );

  server.registerTool(
    'index_codebase',
    {
      title: 'Index a codebase',
      description: 'Scan and atomically index a repository. Remote source transmission requires both global allow policy and per-call consent.',
      inputSchema: indexCodebaseSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (input, context) => result(app, async () => {
      const indexed = await app.indexing.indexCodebase({
        path: input.path,
        embeddingProvider: input.embeddingProvider,
        buildLocalFallback: input.buildLocalFallback,
        includeGitHistory: input.includeGitHistory,
        allowRemoteSourceTransmission: input.allowRemoteSourceTransmission,
        signal: context.mcpReq.signal,
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.include === undefined ? {} : { include: input.include }),
        ...(input.exclude === undefined ? {} : { exclude: input.exclude })
      });
      await reconcileWatcher(app, indexed.manifest.codebase.id);
      return summarizeIndexOperation(indexed);
    })
  );

  server.registerTool(
    'update_index',
    {
      title: 'Update an index',
      description: 'Incrementally reconcile a codebase and atomically activate its refreshed generation.',
      inputSchema: updateIndexSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (input, context) => result(app, async () => {
      const [target] = await app.search.resolveCodebases(input.codebase);
      if (target === undefined) throw new Error('Codebase was not found.');
      const updated = await app.indexing.updateIndex({
        codebaseId: target.codebase.id,
        allowRemoteSourceTransmission: input.allowRemoteSourceTransmission,
        signal: context.mcpReq.signal
      });
      await reconcileWatcher(app, target.codebase.id);
      return summarizeIndexOperation(updated);
    })
  );

  server.registerTool(
    'search_code',
    {
      title: 'Search code',
      description: 'Hybrid lexical, symbol, and compatible-vector search for behavior, concepts, and architecture.',
      inputSchema: searchCodeSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (input, context) => result(app, async () => app.search.searchCode({
      query: input.query,
      includeTests: input.includeTests,
      includeContent: input.includeContent,
      rerank: input.rerank,
      allowRemoteTransmission: input.allowRemoteSourceTransmission,
      signal: context.mcpReq.signal,
      ...(input.codebase === undefined ? {} : { codebase: input.codebase }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.pathFilter === undefined ? {} : { pathFilter: input.pathFilter }),
      ...(input.language === undefined ? {} : { language: input.language })
    }))
  );

  server.registerTool(
    'search_symbol',
    {
      title: 'Search symbols',
      description: 'Exact and fuzzy identifier search that never depends on vector similarity.',
      inputSchema: searchSymbolSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (input, context) => result(app, async () => app.search.searchSymbol({
      query: input.query,
      includeTests: input.includeTests,
      signal: context.mcpReq.signal,
      ...(input.codebase === undefined ? {} : { codebase: input.codebase }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.pathFilter === undefined ? {} : { pathFilter: input.pathFilter }),
      ...(input.language === undefined ? {} : { language: input.language })
    }))
  );

  server.registerTool(
    'search_git_history',
    {
      title: 'Search Git history',
      description: 'Search the local redacted Git-history index for changes, regressions, and prior fixes.',
      inputSchema: searchGitSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (input, context) => result(app, async () => app.search.searchGitHistory({
      query: input.query,
      signal: context.mcpReq.signal,
      ...(input.codebase === undefined ? {} : { codebase: input.codebase }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.pathFilter === undefined ? {} : { pathFilter: input.pathFilter }),
      ...(input.dateFrom === undefined ? {} : { dateFrom: input.dateFrom }),
      ...(input.dateTo === undefined ? {} : { dateTo: input.dateTo }),
      ...(input.author === undefined ? {} : { author: input.author }),
      ...(input.commitType === undefined ? {} : { commitType: input.commitType })
    }))
  );

  server.registerTool(
    'get_chunk',
    {
      title: 'Get an indexed chunk',
      description: 'Return one complete indexed chunk by stable ID.',
      inputSchema: z.object({
        chunkId: z.string().trim().min(1).max(256),
        codebase: codebaseSelector.optional()
      }).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async input => result(app, async () => app.search.getChunk(input.chunkId, input.codebase))
  );

  server.registerTool(
    'get_context',
    {
      title: 'Get adjacent chunks',
      description: 'Return bounded neighboring chunks around a stable search-result chunk ID.',
      inputSchema: z.object({
        chunkId: z.string().trim().min(1).max(256),
        codebase: codebaseSelector.optional(),
        before: z.number().int().min(0).max(20).default(1),
        after: z.number().int().min(0).max(20).default(1)
      }).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async input => result(app, async () => app.search.getContext(
      input.chunkId,
      input.codebase,
      input.before,
      input.after
    ))
  );

  server.registerTool(
    'get_file',
    {
      title: 'Read an indexed file',
      description: 'Read a bounded file or line range strictly inside an explicitly indexed codebase root.',
      inputSchema: z.object({
        codebase: codebaseSelector,
        relativePath: z.string().trim().min(1).max(32_767),
        startLine: z.number().int().min(1).optional(),
        endLine: z.number().int().min(1).optional()
      }).strict().superRefine((value, context) => {
        if (value.startLine !== undefined && value.endLine !== undefined && value.endLine < value.startLine) {
          context.addIssue({ code: 'custom', message: 'endLine must be greater than or equal to startLine.' });
        }
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async input => result(app, async () => app.search.getFile(input.codebase, input.relativePath, {
      ...(input.startLine === undefined ? {} : { startLine: input.startLine }),
      ...(input.endLine === undefined ? {} : { endLine: input.endLine })
    }))
  );

  server.registerTool(
    'index_status',
    {
      title: 'Inspect index status',
      description: 'Return progress, storage health, fingerprints, fallback availability, and optional provider health.',
      inputSchema: z.object({
        codebase: codebaseSelector.optional(),
        checkProviders: z.boolean().default(false),
        allowRemoteSourceTransmission: remoteConsent
      }).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (input, context) => result(app, async () => indexStatus(app, {
      checkProviders: input.checkProviders,
      allowRemoteTransmission: input.allowRemoteSourceTransmission,
      signal: context.mcpReq.signal,
      ...(input.codebase === undefined ? {} : { codebase: input.codebase })
    }))
  );

  server.registerTool(
    'prepare_local_fallback',
    {
      title: 'Prepare a local fallback index',
      description: 'Explicitly build or refresh the offline MiniLM vector index without transmitting source remotely.',
      inputSchema: z.object({ codebase: codebaseSelector }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (input, context) => result(app, async () => {
      const [target] = await app.search.resolveCodebases(input.codebase);
      if (target === undefined) throw new Error('Codebase was not found.');
      const prepared = await app.indexing.prepareLocalFallback(target.codebase.id, context.mcpReq.signal);
      await reconcileWatcher(app, target.codebase.id);
      return summarizeIndexOperation(prepared);
    })
  );

  server.registerTool(
    'clear_index',
    {
      title: 'Clear an index',
      description: 'Destructively delete one exact vector fingerprint or every index for one exact codebase name.',
      inputSchema: clearIndexSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
    },
    async (input, context) => result(app, async () => {
      const codebase = await exactCodebaseByName(app, input.codebaseName);
      let cleared;
      if (input.allIndexes) {
        cleared = await app.indexing.clearIndex(codebase.id, {
          allIndexes: true,
          signal: context.mcpReq.signal
        });
      } else {
        if (input.fingerprintId === undefined) {
          throw new Error('An exact fingerprintId is required unless allIndexes=true.');
        }
        cleared = await app.indexing.clearIndex(codebase.id, {
          fingerprintId: input.fingerprintId,
          signal: context.mcpReq.signal
        });
      }
      await reconcileWatcher(app, codebase.id);
      return {
        codebaseId: cleared.codebaseId,
        deletedAll: cleared.deletedAll,
        removedFingerprint: cleared.removedFingerprint,
        activeIndex: cleared.activeManifest === null ? null : {
          generation: cleared.activeManifest.generation,
          fileCount: cleared.activeManifest.fileCount,
          chunkCount: cleared.activeManifest.chunkCount,
          vectorFingerprints: Object.keys(cleared.activeManifest.vectors),
          gitHistoryEnabled: cleared.activeManifest.git.enabled
        },
        codebaseName: codebase.name,
        deletionSummary: cleared.deletedAll
          ? `Deleted all index data for exact codebase '${codebase.name}'.`
          : `Deleted vector index fingerprint '${cleared.removedFingerprint}' from exact codebase '${codebase.name}'.`
      };
    })
  );

  return server;
}
