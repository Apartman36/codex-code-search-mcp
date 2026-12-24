#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, InvalidArgumentError } from 'commander';
import { APP_NAME, APP_VERSION } from '../constants.js';
import { createApplication, type ApplicationServices } from '../mcp/application.js';
import { indexStatus, listIndexedCodebases, summarizeIndexOperation } from '../mcp/operations.js';
import { boundedJson } from '../mcp/response.js';
import { sanitizeLogText } from '../security/redaction.js';

interface RemoteOptions {
  allowRemoteSourceTransmission: boolean;
}

interface IndexOptions extends RemoteOptions {
  path: string;
  name?: string;
  embeddingProvider: 'local' | 'openrouter';
  buildLocalFallback: boolean;
  includeGitHistory: boolean;
  include: string[];
  exclude: string[];
}

interface SearchOptions extends RemoteOptions {
  query: string;
  codebase?: string;
  limit?: number;
  pathFilter?: string;
  language?: string;
  includeTests: boolean;
  includeContent: boolean;
  rerank: 'auto' | 'off' | 'on';
}

interface SymbolOptions {
  query: string;
  codebase?: string;
  limit?: number;
  pathFilter?: string;
  language?: string;
  includeTests: boolean;
}

interface StatusOptions extends RemoteOptions {
  codebase?: string;
  checkProviders: boolean;
}

interface UpdateOptions extends RemoteOptions {
  codebase: string;
}

let application: Promise<ApplicationServices> | undefined;

function app(): Promise<ApplicationServices> {
  application ??= createApplication().catch((error: unknown) => {
    application = undefined;
    throw error;
  });
  return application;
}

function positiveInteger(value: string): number {
  if (!/^\d+$/u.test(value)) throw new InvalidArgumentError('Expected a positive integer.');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 50) {
    throw new InvalidArgumentError('Expected an integer from 1 to 50.');
  }
  return parsed;
}

function embeddingProvider(value: string): 'local' | 'openrouter' {
  if (value === 'local' || value === 'openrouter') return value;
  throw new InvalidArgumentError('Expected local or openrouter.');
}

function rerankMode(value: string): 'auto' | 'off' | 'on' {
  if (value === 'auto' || value === 'off' || value === 'on') return value;
  throw new InvalidArgumentError('Expected auto, off, or on.');
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function writeResult(services: ApplicationServices, value: unknown): void {
  const response = boundedJson(value, services.config.maxResponseChars);
  process.stdout.write(`${response.text}\n`);
}

async function withApp(operation: (services: ApplicationServices) => Promise<unknown>): Promise<void> {
  const services = await app();
  writeResult(services, await operation(services));
}

export function createCli(): Command {
  const program = new Command();
  program
    .name(APP_NAME)
    .description('Local-first hybrid codebase search and MCP server')
    .version(APP_VERSION)
    .showHelpAfterError();

  program
    .command('index')
    .description('Build and atomically activate a codebase index')
    .requiredOption('--path <path>', 'Repository root to index')
    .option('--name <name>', 'Stable codebase name')
    .option('--embedding-provider <provider>', 'Embedding provider: local or openrouter', embeddingProvider, 'local')
    .option('--build-local-fallback', 'Also build the offline MiniLM fallback', false)
    .option('--include-git-history', 'Index bounded, redacted Git history', false)
    .option('--allow-remote-source-transmission', 'Per-call consent for OpenRouter; global policy must also allow', false)
    .option('--include <glob>', 'Additional include glob; repeatable', collect, [])
    .option('--exclude <glob>', 'Additional exclude glob; repeatable', collect, [])
    .action(async (options: IndexOptions) => withApp(async services => summarizeIndexOperation(
      await services.indexing.indexCodebase({
        path: options.path,
        embeddingProvider: options.embeddingProvider,
        buildLocalFallback: options.buildLocalFallback,
        includeGitHistory: options.includeGitHistory,
        allowRemoteSourceTransmission: options.allowRemoteSourceTransmission,
        ...(options.name === undefined ? {} : { name: options.name }),
        ...(options.include.length === 0 ? {} : { include: options.include }),
        ...(options.exclude.length === 0 ? {} : { exclude: options.exclude })
      })
    )));

  program
    .command('search')
    .description('Search indexed code by concept or behavior')
    .requiredOption('--query <query>', 'Natural-language or code query')
    .option('--codebase <selector>', 'Codebase name or stable ID')
    .option('--limit <count>', 'Maximum results (1-50)', positiveInteger)
    .option('--path-filter <glob>', 'Relative-path glob')
    .option('--language <language>', 'Language filter')
    .option('--no-include-tests', 'Exclude test chunks')
    .option('--include-content', 'Include full indexed chunk content', false)
    .option('--rerank <mode>', 'Reranking mode: auto, off, or on', rerankMode, 'auto')
    .option('--allow-remote-source-transmission', 'Per-call consent for OpenRouter; global policy must also allow', false)
    .action(async (options: SearchOptions) => withApp(async services => services.search.searchCode({
      query: options.query,
      includeTests: options.includeTests,
      includeContent: options.includeContent,
      rerank: options.rerank,
      allowRemoteTransmission: options.allowRemoteSourceTransmission,
      ...(options.codebase === undefined ? {} : { codebase: options.codebase }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.pathFilter === undefined ? {} : { pathFilter: options.pathFilter }),
      ...(options.language === undefined ? {} : { language: options.language })
    })));

  program
    .command('search-symbol')
    .description('Search exact and fuzzy symbols without vector similarity')
    .requiredOption('--query <query>', 'Identifier to find')
    .option('--codebase <selector>', 'Codebase name or stable ID')
    .option('--limit <count>', 'Maximum results (1-50)', positiveInteger)
    .option('--path-filter <glob>', 'Relative-path glob')
    .option('--language <language>', 'Language filter')
    .option('--no-include-tests', 'Exclude test chunks')
    .action(async (options: SymbolOptions) => withApp(async services => services.search.searchSymbol({
      query: options.query,
      includeTests: options.includeTests,
      ...(options.codebase === undefined ? {} : { codebase: options.codebase }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.pathFilter === undefined ? {} : { pathFilter: options.pathFilter }),
      ...(options.language === undefined ? {} : { language: options.language })
    })));

  program
    .command('status')
    .description('Show index, provider, and fallback status')
    .option('--codebase <selector>', 'Codebase name or stable ID')
    .option('--check-providers', 'Run provider health checks (local model inference can be slow)', false)
    .option('--allow-remote-source-transmission', 'Consent to synthetic OpenRouter health check; global policy must also allow', false)
    .action(async (options: StatusOptions) => withApp(async services => indexStatus(services, {
      checkProviders: options.checkProviders,
      allowRemoteTransmission: options.allowRemoteSourceTransmission,
      ...(options.codebase === undefined ? {} : { codebase: options.codebase })
    })));

  program
    .command('update')
    .description('Incrementally reconcile and atomically update an index')
    .requiredOption('--codebase <selector>', 'Codebase name or stable ID')
    .option('--allow-remote-source-transmission', 'Per-call consent for changed source; global policy must also allow', false)
    .action(async (options: UpdateOptions) => withApp(async services => {
      const [target] = await services.search.resolveCodebases(options.codebase);
      if (target === undefined) throw new Error('Codebase was not found.');
      return summarizeIndexOperation(await services.indexing.updateIndex({
        codebaseId: target.codebase.id,
        allowRemoteSourceTransmission: options.allowRemoteSourceTransmission
      }));
    }));

  program
    .command('list')
    .description('List indexed codebases')
    .action(async () => withApp(listIndexedCodebases));

  program
    .command('server')
    .description('Run the MCP server over stdio')
    .action(async () => {
      const { serveCodeSearchStdio } = await import('../server.js');
      await serveCodeSearchStdio({ app: await app() });
    });

  return program;
}

export async function runCli(argv: readonly string[] = process.argv): Promise<void> {
  await createCli().parseAsync([...argv]);
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    const entryPath = realpathSync.native(resolve(entry));
    const modulePath = realpathSync.native(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? entryPath.toLowerCase() === modulePath.toLowerCase()
      : entryPath === modulePath;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli().catch(error => {
    const message = sanitizeLogText(error instanceof Error ? error.message : 'CLI operation failed.', 4_000);
    process.stderr.write(`${JSON.stringify({ level: 'error', message })}\n`);
    process.exitCode = 1;
  });
}
