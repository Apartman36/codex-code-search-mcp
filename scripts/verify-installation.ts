import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { loadConfig, redactedConfig } from '../src/config/config.js';
import { verifyLocalModelBundle } from '../src/embeddings/local-model-manifest.js';
import { createCodeSearchMcpServer } from '../src/mcp/server.js';
import { chunkFile } from '../src/parsing/chunker.js';
import { scanCodebase } from '../src/scanning/scanner.js';
import { LanceGenerationStore } from '../src/storage/index.js';

const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
if (major < 22) throw new Error(`Node.js 22.12 or newer is required; detected ${process.version}.`);

const config = loadConfig();
const redacted = redactedConfig(config);
if (JSON.stringify(redacted).includes(config.openRouter.apiKey) && config.openRouter.apiKey.length > 0) {
  throw new Error('Redacted configuration unexpectedly contains the configured credential.');
}

const model = await verifyLocalModelBundle(config.modelCacheDir);
const scan = await scanCodebase(resolve('tests/fixtures/sample-codebase'), { maxFileBytes: config.maxFileBytes });
const sample = scan.files.find(file => file.relativePath === 'src/auth/access-token.ts');
if (sample === undefined) throw new Error('Scanner did not discover the expected fixture source file.');
const chunks = await chunkFile(sample, 'installation-check');
if (chunks.length === 0) throw new Error('Tree-sitter/fallback chunker emitted no fixture chunks.');

const temporary = await mkdtemp(resolve(tmpdir(), 'codex-code-search-install-'));
try {
  const store = new LanceGenerationStore({ dataDir: temporary });
  await store.initialize();
  const registry = await store.getRegistry();
  if (registry.registry.schemaVersion !== 1) throw new Error('Storage registry schema did not initialize correctly.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}

const noop = (): void => undefined;
const logger = { debug: noop, info: noop, warn: noop, error: noop };
const store = new LanceGenerationStore({ dataDir: temporary }, logger);
const mockApp = {
  config,
  logger,
  store,
  indexing: {
    indexCodebase: async () => { throw new Error('not called'); },
    updateIndex: async () => { throw new Error('not called'); },
    prepareLocalFallback: async () => { throw new Error('not called'); },
    clearIndex: async () => { throw new Error('not called'); },
    progress: () => []
  },
  search: {
    listCodebases: async () => ({ registry: { schemaVersion: 1, codebases: {} }, recoveredEntries: 0 }),
    resolveCodebases: async () => [],
    searchCode: async () => ({ results: [], degraded: true, diagnostic: [], searchedCodebases: [], reranker: 'off' }),
    searchSymbol: async () => ({ results: [], degraded: false, diagnostic: [], searchedCodebases: [], reranker: 'n/a' }),
    searchGitHistory: async () => [],
    getChunk: async () => { throw new Error('not called'); },
    getContext: async () => [],
    getFile: async () => { throw new Error('not called'); }
  }
};
createCodeSearchMcpServer(mockApp as never);

console.error(`Installation verification passed: Node=${process.version} scannedFiles=${scan.files.length} sampleChunks=${chunks.length}.`);
console.error(`Local model cache: ${model.valid ? `verified (${model.totalBytes} bytes)` : 'not prepared; run npm run model:download'}.`);
console.error(`OpenRouter credentials: ${config.openRouter.configured ? 'configured' : 'not configured'} (value not displayed).`);
