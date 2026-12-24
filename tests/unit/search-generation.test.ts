import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/config/config.js';
import type { Logger } from '../../src/logging/logger.js';
import { SearchService } from '../../src/search/search-service.js';
import { embeddingFingerprintId } from '../../src/storage/fingerprint.js';
import type { LanceGenerationStore } from '../../src/storage/index.js';
import type { GitHistoryRecord, IndexManifest } from '../../src/types.js';

const logger: Logger = {
  debug: () => undefined,
  error: () => undefined,
  info: () => undefined,
  warn: () => undefined
};

function manifest(generation: string): IndexManifest {
  const root = resolve('.');
  return {
    schemaVersion: 1,
    generation,
    createdAt: '2026-08-21T00:00:00.000Z',
    activatedAt: '2026-08-21T00:00:00.000Z',
    codebase: {
      id: 'generation-test',
      name: 'generation-test',
      root,
      rootKey: root.replaceAll('\\', '/').toLocaleLowerCase('en-US')
    },
    chunkerFingerprint: 'generation-test',
    lexicalTable: 'chunks_generation_test',
    files: {},
    vectors: {},
    git: {
      enabled: true,
      commitCount: 1,
      lastCommit: 'a'.repeat(40),
      tableName: 'git_history'
    },
    fileCount: 0,
    chunkCount: 0,
    lastIndexedAt: '2026-08-21T00:00:00.000Z'
  };
}

const record: GitHistoryRecord = {
  id: 'record',
  codebaseId: 'generation-test',
  sha: 'b'.repeat(40),
  parentSha: 'a'.repeat(40),
  committedAt: '2026-08-21T00:00:00.000Z',
  authorName: 'Test Author',
  authorEmail: '<redacted>',
  subject: 'fix generation retry',
  body: '',
  changedPaths: 'src/search.ts',
  changeTypes: 'M',
  excerpt: '',
  commitType: 'fix',
  insertions: 1,
  deletions: 0,
  searchText: 'fix generation retry src search'
};

describe('SearchService generation consistency', () => {
  it('retries the complete Git query when activation changes during retrieval', async () => {
    const first = manifest('generation-one');
    const second = manifest('generation-two');
    let active = first;
    let searchCalls = 0;
    const store = {
      getRegistry: vi.fn(async () => ({
        registry: {
          schemaVersion: 1,
          codebases: {
            [first.codebase.id]: {
              codebase: first.codebase,
              activeGeneration: active.generation,
              manifestPath: active.generation + '/manifest.json',
              updatedAt: active.lastIndexedAt
            }
          }
        },
        recoveredEntries: 0
      })),
      getActiveManifest: vi.fn(async () => active),
      gitHistorySearch: vi.fn(async () => {
        searchCalls += 1;
        if (searchCalls === 1) active = second;
        return [{ record, score: 1 }];
      })
    } as unknown as LanceGenerationStore;
    const search = new SearchService(store, { defaultResultLimit: 8 } as AppConfig, logger);

    const result = await search.searchGitHistory({ query: 'generation retry' });

    expect(searchCalls).toBe(2);
    expect(result).toEqual([expect.objectContaining({ id: record.id, codebase: first.codebase.name })]);
  });

  it('checks active manifest once per codebase and supports inclusive YYYY-MM-DD and timezone date filters', async () => {
    const active = manifest('generation-date-test');
    const hits = [
      { record: { ...record, id: 'early', committedAt: '2026-08-20T23:59:59Z' }, score: 3 },
      { record: { ...record, id: 'same-day-utc', committedAt: '2026-08-21T15:30:00Z' }, score: 2 },
      { record: { ...record, id: 'same-day-tz', committedAt: '2026-08-22T01:00:00+03:00' }, score: 1.5 },
      { record: { ...record, id: 'next-day', committedAt: '2026-08-22T00:00:01Z' }, score: 1 }
    ];
    const getActiveManifest = vi.fn(async () => active);
    const store = {
      getRegistry: vi.fn(async () => ({
        registry: {
          schemaVersion: 1,
          codebases: {
            [active.codebase.id]: {
              codebase: active.codebase,
              activeGeneration: active.generation,
              manifestPath: active.generation + '/manifest.json',
              updatedAt: active.lastIndexedAt
            }
          }
        },
        recoveredEntries: 0
      })),
      getActiveManifest,
      gitHistorySearch: vi.fn(async () => hits)
    } as unknown as LanceGenerationStore;
    const search = new SearchService(store, { defaultResultLimit: 8 } as AppConfig, logger);

    const filtered = await search.searchGitHistory({
      query: 'generation retry',
      dateFrom: '2026-08-21',
      dateTo: '2026-08-21'
    });

    expect(filtered.map(item => item.id)).toEqual(['same-day-utc', 'same-day-tz']);
    // 1 call in resolveCodebases + 1 call after gitHistorySearch (not 1 per hit).
    expect(getActiveManifest).toHaveBeenCalledTimes(2);
  });

  it('rejects prototype keys in getFile without crashing', async () => {
    const active = manifest('generation-proto-test');
    const store = {
      getRegistry: vi.fn(async () => ({
        registry: {
          schemaVersion: 1,
          codebases: {
            [active.codebase.id]: {
              codebase: active.codebase,
              activeGeneration: active.generation,
              manifestPath: active.generation + '/manifest.json',
              updatedAt: active.lastIndexedAt
            }
          }
        },
        recoveredEntries: 0
      })),
      getActiveManifest: vi.fn(async () => active)
    } as unknown as LanceGenerationStore;
    const search = new SearchService(store, { defaultResultLimit: 8, maxFileBytes: 4_096, maxResponseChars: 4_096 } as AppConfig, logger);

    await expect(search.getFile(active.codebase.id, 'toString')).rejects.toThrow(/not part of the active index/iu);
    await expect(search.getFile(active.codebase.id, 'constructor')).rejects.toThrow(/not part of the active index/iu);
  });

  it('does not report degraded mode when a compatible vector query succeeds with zero filtered hits', async () => {
    const fingerprint = {
      provider: 'openrouter' as const,
      model: 'nvidia/nemotron-3-embed-1b:free',
      revision: '20260716',
      dimension: 2_048,
      dtype: 'float32',
      normalized: true,
      queryPrefix: 'query: ',
      documentPrefix: 'passage: ',
      chunkerSchemaVersion: 1
    };
    const active = manifest('generation-vector-zero');
    const fingerprintId = embeddingFingerprintId(fingerprint);
    active.vectors[fingerprintId] = {
      fingerprintId,
      fingerprint,
      tableName: 'vec_test',
      chunkCount: 1,
      builtAt: active.lastIndexedAt
    };
    const unitVector = Array.from({ length: 2_048 }, (_, index) => (index === 0 ? 1 : 0));
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ data: [{ index: 0, embedding: unitVector }] })
    );
    try {
      const store = {
        getRegistry: vi.fn(async () => ({
          registry: {
            schemaVersion: 1,
            codebases: {
              [active.codebase.id]: {
                codebase: active.codebase,
                activeGeneration: active.generation,
                manifestPath: active.generation + '/manifest.json',
                updatedAt: active.lastIndexedAt
              }
            }
          },
          recoveredEntries: 0
        })),
        getActiveManifest: vi.fn(async () => active),
        lexicalSearch: vi.fn(async () => []),
        symbolSearch: vi.fn(async () => []),
        vectorSearch: vi.fn(async () => [])
      } as unknown as LanceGenerationStore;
      const config = {
        defaultResultLimit: 8,
        openRouter: {
          apiKey: 'TEST_ONLY_OPENROUTER_KEY_0123456789',
          configured: true,
          baseUrl: 'https://openrouter.example/api/v1',
          embeddingModel: 'nvidia/nemotron-3-embed-1b:free',
          allowPaidFallback: false as const,
          rerankMode: 'off' as const,
          rerankModel: 'nvidia/llama-nemotron-rerank-vl-1b-v2:free',
          sourceTransmissionDefault: 'allow' as const
        }
      } as AppConfig;
      const search = new SearchService(store, config, logger);

      const response = await search.searchCode({
        query: 'nonexistent filter match',
        pathFilter: 'does-not-exist/**',
        rerank: 'off',
        allowRemoteTransmission: true
      });

      expect(response.degraded).toBe(false);
      expect(response.results).toEqual([]);
      expect(response.diagnostic.join('\n')).not.toMatch(/DEGRADED MODE/u);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
