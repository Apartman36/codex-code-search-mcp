import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/config/config.js';
import type { Logger } from '../../src/logging/logger.js';
import { SearchService } from '../../src/search/search-service.js';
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
});
