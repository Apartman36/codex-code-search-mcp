import { describe, expect, it } from 'vitest';
import { applyRerankerScores, reciprocalRankFusion } from '../../src/search/ranking.js';
import { rankSymbols, symbolScore } from '../../src/search/symbol-search.js';
import { makeChunk } from './helpers.js';

describe('reciprocal rank fusion', () => {
  it('rewards candidates present in multiple retrieval sources', () => {
    const lexicalOnly = makeChunk({ id: 'lexical-only' });
    const shared = makeChunk({ id: 'shared' });
    const vectorOnly = makeChunk({ id: 'vector-only' });
    const results = reciprocalRankFusion(
      {
        lexical: [
          { chunk: lexicalOnly, score: 9 },
          { chunk: shared, score: 8 }
        ],
        vector: [
          { chunk: vectorOnly, score: 0.99 },
          { chunk: shared, score: 0.9 }
        ]
      },
      { limit: 3, maxPerFile: 3 }
    );

    expect(results.map(result => result.chunk.id)).toEqual(['shared', 'lexical-only', 'vector-only']);
    expect(results[0]).toMatchObject({ lexicalRank: 2, vectorRank: 2 });
    expect(results[1]).toMatchObject({ lexicalRank: 1, vectorRank: null });
  });

  it('deduplicates repeated IDs within and across sources', () => {
    const canonical = makeChunk({ id: 'same', content: 'canonical' });
    const duplicate = makeChunk({ id: 'same', content: 'duplicate' });
    const results = reciprocalRankFusion(
      {
        lexical: [
          { chunk: canonical, score: 10 },
          { chunk: duplicate, score: 5 }
        ],
        vector: [{ chunk: duplicate, score: 0.9 }]
      },
      { limit: 5, maxPerFile: 5 }
    );

    expect(results).toHaveLength(1);
    expect(results[0]?.chunk.content).toBe('canonical');
    expect(results[0]).toMatchObject({ lexicalRank: 1, vectorRank: 1 });
  });

  it('suppresses highly overlapping chunks and enforces per-file diversity', () => {
    const dominant = makeChunk({ id: 'dominant', relativePath: 'src/auth.ts', pathKey: 'src/auth.ts', startLine: 1, endLine: 10 });
    const overlap = makeChunk({ id: 'overlap', relativePath: 'src/auth.ts', pathKey: 'src/auth.ts', startLine: 3, endLine: 9 });
    const sameFile = makeChunk({ id: 'later', relativePath: 'src/auth.ts', pathKey: 'src/auth.ts', startLine: 30, endLine: 40 });
    const otherFile = makeChunk({ id: 'other', relativePath: 'src/session.ts', pathKey: 'src/session.ts' });
    const results = reciprocalRankFusion(
      {
        lexical: [
          { chunk: dominant, score: 10 },
          { chunk: overlap, score: 9 },
          { chunk: sameFile, score: 8 },
          { chunk: otherFile, score: 7 }
        ]
      },
      { limit: 4, maxPerFile: 1 }
    );

    expect(results.map(result => result.chunk.id)).toEqual(['dominant', 'other']);
  });

  it('filters tests or downweights them and applies exact symbol bonuses', () => {
    const production = makeChunk({ id: 'production', symbol: 'restoreSession', qualifiedSymbol: 'restoreSession' });
    const test = makeChunk({ id: 'test', relativePath: 'tests/auth.test.ts', pathKey: 'tests/auth.test.ts', isTest: true });
    const sources = {
      lexical: [
        { chunk: test, score: 10 },
        { chunk: production, score: 9 }
      ]
    };

    const excluded = reciprocalRankFusion(sources, { limit: 5, includeTests: false, query: 'restoreSession' });
    const included = reciprocalRankFusion(sources, {
      limit: 5,
      includeTests: true,
      testWeight: 0.1,
      query: 'restoreSession'
    });

    expect(excluded.map(result => result.chunk.id)).toEqual(['production']);
    expect(included.map(result => result.chunk.id)).toEqual(['production', 'test']);
  });

  it('uses symbol-source weighting and stable path/line/id tie breakers', () => {
    const alpha = makeChunk({ id: 'z-id', relativePath: 'a.ts', pathKey: 'a.ts', startLine: 20 });
    const beta = makeChunk({ id: 'a-id', relativePath: 'b.ts', pathKey: 'b.ts', startLine: 1 });
    const symbol = makeChunk({ id: 'symbol', relativePath: 'z.ts', pathKey: 'z.ts' });
    const weighted = reciprocalRankFusion(
      {
        lexical: [{ chunk: alpha, score: 1 }],
        symbol: [{ chunk: symbol, score: 1 }]
      },
      { limit: 2, rrfK: 60 }
    );
    const tied = reciprocalRankFusion(
      {
        lexical: [{ chunk: beta, score: 1 }],
        vector: [{ chunk: alpha, score: 1 }]
      },
      { limit: 2, rrfK: 60 }
    );

    expect(weighted.map(result => result.chunk.id)).toEqual(['symbol', 'z-id']);
    expect(tied.map(result => result.chunk.id)).toEqual(['z-id', 'a-id']);
  });
});

describe('reranker application', () => {
  it('places scored candidates first, preserves missing scores, and does not mutate inputs', () => {
    const first = reciprocalRankFusion(
      { lexical: [{ chunk: makeChunk({ id: 'first' }), score: 10 }] },
      { limit: 1 }
    )[0];
    const second = reciprocalRankFusion(
      { lexical: [{ chunk: makeChunk({ id: 'second' }), score: 9 }] },
      { limit: 1 }
    )[0];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (first === undefined || second === undefined) return;
    const input = [first, second];
    const output = applyRerankerScores(input, new Map([['second', 0.99]]));

    expect(output.map(result => result.chunk.id)).toEqual(['second', 'first']);
    expect(output.map(result => result.rerankerScore)).toEqual([0.99, null]);
    expect(input.map(result => result.rerankerScore)).toEqual([null, null]);
  });
});

describe('symbol ranking', () => {
  it('orders exact, qualified, case-insensitive, prefix, token, and fuzzy matches', () => {
    const exact = makeChunk({ id: 'exact', symbol: 'SessionStore', qualifiedSymbol: 'SessionStore' });
    const qualified = makeChunk({ id: 'qualified', symbol: 'Store', qualifiedSymbol: 'Auth.SessionStore' });
    const insensitive = makeChunk({ id: 'insensitive', symbol: 'sessionstore', qualifiedSymbol: 'sessionstore' });
    const prefix = makeChunk({ id: 'prefix', symbol: 'SessionStoreFactory', qualifiedSymbol: 'SessionStoreFactory' });

    expect(symbolScore(exact, 'SessionStore')).toBe(10);
    expect(symbolScore(qualified, 'Auth.SessionStore')).toBe(9.5);
    expect(symbolScore(insensitive, 'SessionStore')).toBe(8);
    expect(symbolScore(prefix, 'SessionStore')).toBe(6);
    expect(symbolScore(makeChunk({ symbol: 'refreshSessionToken' }), 'session token')).toBe(3);
    expect(symbolScore(makeChunk({ symbol: 'restoreSession' }), 'restoreSesion')).toBeGreaterThan(0);
    expect(symbolScore(makeChunk({ symbol: 'x'.repeat(10_000) }), 'y'.repeat(256))).toBe(0);
    expect(symbolScore(makeChunk({ symbol: 'unrelated' }), '')).toBe(0);
  });

  it('ranks deterministically and respects limits', () => {
    const chunks = [
      makeChunk({ id: 'b', symbol: 'restoreSession', relativePath: 'b.ts', pathKey: 'b.ts' }),
      makeChunk({ id: 'a', symbol: 'restoreSession', relativePath: 'a.ts', pathKey: 'a.ts' }),
      makeChunk({ id: 'case', symbol: 'restoresession', relativePath: 'c.ts', pathKey: 'c.ts' }),
      makeChunk({ id: 'none', symbol: 'unrelated' })
    ];

    expect(rankSymbols(chunks, 'restoreSession', 2).map(result => result.chunk.id)).toEqual(['a', 'b']);
    expect(rankSymbols(chunks, 'no-match')).toEqual([]);
  });
});
