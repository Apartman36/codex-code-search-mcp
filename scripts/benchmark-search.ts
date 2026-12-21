import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus, platform, release, tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { loadConfig } from '../src/config/config.js';
import { MiniLmEmbeddingProvider } from '../src/embeddings/minilm-embedding-provider.js';
import { IndexingService } from '../src/indexing/indexer.js';
import { createLogger } from '../src/logging/logger.js';
import { SearchService } from '../src/search/search-service.js';
import { LanceGenerationStore } from '../src/storage/index.js';
import { sha256 } from '../src/utils/hash.js';

interface ExpectedTarget {
  path: string;
  symbol: string;
  relevance: number;
}

interface EvaluationQuery {
  id: string;
  language: string;
  searchMode: 'code' | 'git_history' | 'symbol';
  query: string;
  includeTests: boolean;
  expectedTargets: ExpectedTarget[];
}

interface Dataset {
  schemaVersion: number;
  codebase: string;
  fixtureRoot: string;
  queries: EvaluationQuery[];
}

interface Lead {
  path: string;
  symbol: string;
}

interface MetricSummary {
  recallAt5: number;
  recallAt10: number;
  mrr: number;
  nDcgAt10: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
}

function percentile(values: readonly number[], quantile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * quantile) - 1))] ?? 0;
}

function targetMatches(target: ExpectedTarget, lead: Lead): boolean {
  return target.path === lead.path && (target.symbol === lead.symbol || target.symbol === '' || lead.symbol === '');
}

function metrics(queryResults: Array<{ expected: ExpectedTarget[]; leads: Lead[]; latencyMs: number }>): MetricSummary {
  const recall = (k: number): number =>
    queryResults.reduce((total, result) => {
      const retrieved = result.leads.slice(0, k);
      const found = result.expected.filter(target => retrieved.some(lead => targetMatches(target, lead))).length;
      return total + found / Math.max(1, result.expected.length);
    }, 0) / Math.max(1, queryResults.length);
  const mrr = queryResults.reduce((total, result) => {
    const rank = result.leads.findIndex(lead => result.expected.some(target => targetMatches(target, lead)));
    return total + (rank < 0 ? 0 : 1 / (rank + 1));
  }, 0) / Math.max(1, queryResults.length);
  const nDcgAt10 = queryResults.reduce((total, result) => {
    const matchedTargets = new Set<number>();
    const gain = result.leads.slice(0, 10).reduce((sum, lead, index) => {
      const targetIndex = result.expected.findIndex(
        (target, candidateIndex) => !matchedTargets.has(candidateIndex) && targetMatches(target, lead)
      );
      if (targetIndex < 0) return sum;
      matchedTargets.add(targetIndex);
      const relevance = result.expected[targetIndex]?.relevance ?? 0;
      return sum + (2 ** relevance - 1) / Math.log2(index + 2);
    }, 0);
    const ideal = [...result.expected]
      .sort((left, right) => right.relevance - left.relevance)
      .slice(0, 10)
      .reduce((sum, target, index) => sum + (2 ** target.relevance - 1) / Math.log2(index + 2), 0);
    return total + (ideal === 0 ? 0 : gain / ideal);
  }, 0) / Math.max(1, queryResults.length);
  const latencies = queryResults.map(result => result.latencyMs);
  return {
    recallAt5: recall(5),
    recallAt10: recall(10),
    mrr,
    nDcgAt10,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95)
  };
}

const datasetSource = await readFile(resolve('tests/retrieval-evals/queries.json'), 'utf8');
const dataset = JSON.parse(datasetSource) as Dataset;
const evaluationQueries = dataset.queries.filter(query => query.searchMode !== 'git_history');
const temporary = await mkdtemp(resolve(tmpdir(), 'codex-code-search-benchmark-'));
const baseConfig = loadConfig();
const config = { ...baseConfig, dataDir: temporary };
const logger = createLogger('error');
const store = new LanceGenerationStore({ dataDir: temporary, createVectorIndexAtRows: 10_000 }, logger);
await store.initialize();
try {
  const indexer = new IndexingService(store, config, logger);
  const indexingStarted = performance.now();
  const indexed = await indexer.indexCodebase({
    path: resolve(dataset.fixtureRoot),
    name: dataset.codebase,
    embeddingProvider: 'local',
    includeGitHistory: false
  });
  const indexingMs = performance.now() - indexingStarted;
  const codebaseId = indexed.manifest.codebase.id;
  const localVector = Object.values(indexed.manifest.vectors).find(vector => vector.fingerprint.provider === 'local');
  if (localVector === undefined) throw new Error('Benchmark local vector index was not created.');
  const localFingerprint = localVector.fingerprint;
  const provider = new MiniLmEmbeddingProvider(config);
  const search = new SearchService(store, config, logger);
  const modes: Record<string, Array<{ expected: ExpectedTarget[]; leads: Lead[]; latencyMs: number }>> = {
    symbolOnly: [],
    bm25Only: [],
    vectorOnly: [],
    hybridRrf: []
  };
  const perQuery: Record<string, Record<string, Lead[]>> = {};
  for (const query of evaluationQueries) {
    const queryLeads: Record<string, Lead[]> = {};
    perQuery[query.id] = queryLeads;
    let started = performance.now();
    const symbols = await store.symbolSearch(codebaseId, query.query, { limit: 10, includeTests: query.includeTests });
    let leads = symbols.map(hit => ({ path: hit.chunk.relativePath, symbol: hit.chunk.symbol }));
    modes.symbolOnly?.push({ expected: query.expectedTargets, leads, latencyMs: performance.now() - started });
    queryLeads.symbolOnly = leads;

    started = performance.now();
    const lexical = await store.lexicalSearch(codebaseId, query.query, { limit: 10, includeTests: query.includeTests });
    leads = lexical.map(hit => ({ path: hit.chunk.relativePath, symbol: hit.chunk.symbol }));
    modes.bm25Only?.push({ expected: query.expectedTargets, leads, latencyMs: performance.now() - started });
    queryLeads.bm25Only = leads;

    started = performance.now();
    const queryVector = await provider.embedQuery(query.query);
    const vector = await store.vectorSearch(codebaseId, localFingerprint, queryVector, {
      limit: 10,
      includeTests: query.includeTests
    });
    leads = vector.map(hit => ({ path: hit.chunk.relativePath, symbol: hit.chunk.symbol }));
    modes.vectorOnly?.push({ expected: query.expectedTargets, leads, latencyMs: performance.now() - started });
    queryLeads.vectorOnly = leads;

    started = performance.now();
    const hybrid = query.searchMode === 'symbol'
      ? await search.searchSymbol({ query: query.query, codebase: codebaseId, limit: 10, includeTests: query.includeTests })
      : await search.searchCode({
          query: query.query,
          codebase: codebaseId,
          limit: 10,
          includeTests: query.includeTests,
          rerank: 'off',
          allowRemoteTransmission: false
        });
    leads = hybrid.results.map(hit => ({ path: hit.relativePath, symbol: hit.symbol }));
    modes.hybridRrf?.push({ expected: query.expectedTargets, leads, latencyMs: performance.now() - started });
    queryLeads.hybridRrf = leads;
  }
  const result = {
    schemaVersion: 1,
    measuredAt: new Date().toISOString(),
    environment: {
      platform: platform(),
      release: release(),
      cpu: cpus()[0]?.model ?? 'unknown',
      logicalProcessors: cpus().length,
      node: process.version
    },
    corpus: {
      fixture: dataset.fixtureRoot,
      queryDatasetSha256: sha256(datasetSource),
      files: indexed.manifest.fileCount,
      chunks: indexed.manifest.chunkCount,
      evaluatedQueries: evaluationQueries.length,
      excludedGitHistoryQueries: dataset.queries.length - evaluationQueries.length,
      indexingMs
    },
    embedding: {
      fingerprintId: localVector.fingerprintId,
      fingerprint: localFingerprint
    },
    procedure: {
      command: 'npm run benchmark',
      repetitionsPerQuery: 1,
      warmupQueries: 0,
      watcherEnabled: false,
      dataDirectory: 'fresh temporary directory removed after the run'
    },
    metrics: Object.fromEntries(Object.entries(modes).map(([name, values]) => [name, metrics(values)])),
    reranker: {
      measured: false,
      reason: 'OpenRouter synthetic preflight returned HTTP 403; auto mode remains disabled and no scores are fabricated.'
    },
    notes: [
      'MiniLM is English-centric; Russian metrics are reported without claiming multilingual quality.',
      'Latency includes query embedding for vector and hybrid modes but excludes one-time index construction.',
      'Git-history retrieval is verified separately with programmatically created repositories.'
    ],
    perQuery
  };
  const outputArgument = process.argv.find(argument => argument.startsWith('--output='));
  const output = resolve(outputArgument?.slice('--output='.length) ?? 'docs/benchmarks/latest.json');
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.error(`Benchmark complete: queries=${evaluationQueries.length} files=${indexed.manifest.fileCount} chunks=${indexed.manifest.chunkCount}.`);
  for (const [mode, value] of Object.entries(result.metrics)) {
    console.error(`${mode}: Recall@5=${value.recallAt5.toFixed(3)} Recall@10=${value.recallAt10.toFixed(3)} MRR=${value.mrr.toFixed(3)} nDCG@10=${value.nDcgAt10.toFixed(3)} p95=${value.p95LatencyMs.toFixed(1)}ms`);
  }
  console.error(`Results written to ${output}.`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
