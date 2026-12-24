import { describe, expect, it } from 'vitest';
import { chunkFile, chunkerFingerprint } from '../../src/parsing/chunker.js';
import { makeScannedFile } from './helpers.js';

describe('Tree-sitter chunking', () => {
  it('extracts TypeScript classes, methods, functions, comments, and qualified symbols', async () => {
    const content = [
      '/** Owns session lifecycle. */',
      'export class SessionStore {',
      '  // Refresh a token.',
      '  refreshToken(value: string): string {',
      '    return value;',
      '  }',
      '}',
      '',
      '// Restore from persisted state.',
      'export function restoreSession(id: string): string {',
      '  return id;',
      '}',
      ''
    ].join('\n');
    const chunks = await chunkFile(makeScannedFile('src/session-store.ts', 'typescript', content), 'sample');

    const classChunk = chunks.find(chunk => chunk.symbol === 'SessionStore');
    const methodChunk = chunks.find(chunk => chunk.symbol === 'refreshToken');
    const functionChunk = chunks.find(chunk => chunk.symbol === 'restoreSession');
    expect(classChunk).toMatchObject({
      chunkType: 'class',
      qualifiedSymbol: 'SessionStore',
      parentSymbol: '',
      startLine: 2,
      endLine: 7
    });
    expect(classChunk?.comments).toContain('Owns session lifecycle');
    expect(methodChunk).toMatchObject({
      chunkType: 'method',
      qualifiedSymbol: 'SessionStore.refreshToken',
      parentSymbol: 'SessionStore',
      startLine: 4,
      endLine: 6
    });
    expect(methodChunk?.comments).toContain('Refresh a token');
    expect(functionChunk).toMatchObject({
      chunkType: 'function',
      qualifiedSymbol: 'restoreSession',
      startLine: 10,
      endLine: 12
    });
    expect(functionChunk?.signature).toContain('function restoreSession');
    expect(functionChunk?.searchText).toContain('session store');
  });

  it('extracts JavaScript and Python semantic definitions', async () => {
    const javascript = await chunkFile(
      makeScannedFile('src/refresh.js', 'javascript', 'export function refreshSession() {\n  return true;\n}\n'),
      'sample'
    );
    const python = await chunkFile(
      makeScannedFile(
        'workers/session.py',
        'python',
        'class SessionWorker:\n    def restore_session(self):\n        return True\n'
      ),
      'sample'
    );

    expect(javascript).toEqual(expect.arrayContaining([expect.objectContaining({ symbol: 'refreshSession' })]));
    expect(python).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ symbol: 'SessionWorker', chunkType: 'class' }),
        expect.objectContaining({
          symbol: 'restore_session',
          parentSymbol: 'SessionWorker',
          qualifiedSymbol: 'SessionWorker.restore_session'
        })
      ])
    );
  });

  it('keeps semantic IDs stable when bodies and unrelated preceding definitions change', async () => {
    const original = makeScannedFile(
      'src/stable.ts',
      'typescript',
      'export function alpha() {\n  return 1;\n}\n\nexport function beta() {\n  return 2;\n}\n'
    );
    const edited = makeScannedFile(
      'src/stable.ts',
      'typescript',
      [
        'export function inserted() {',
        '  return 0;',
        '}',
        '',
        'export function alpha() {',
        '  return 99;',
        '}',
        '',
        'export function beta() {',
        '  return 2;',
        '}',
        ''
      ].join('\n')
    );
    const [first, second, repeated] = await Promise.all([
      chunkFile(original, 'sample'),
      chunkFile(edited, 'sample'),
      chunkFile(original, 'sample')
    ]);
    const alphaFirst = first.find(chunk => chunk.symbol === 'alpha');
    const alphaSecond = second.find(chunk => chunk.symbol === 'alpha');
    const alphaRepeated = repeated.find(chunk => chunk.symbol === 'alpha');
    const betaFirst = first.find(chunk => chunk.symbol === 'beta');
    const betaSecond = second.find(chunk => chunk.symbol === 'beta');

    expect(alphaFirst?.id).toBe(alphaRepeated?.id);
    expect(alphaFirst?.id).toBe(alphaSecond?.id);
    expect(alphaFirst?.contentHash).not.toBe(alphaSecond?.contentHash);
    expect(betaFirst?.id).toBe(betaSecond?.id);
  });

  it('segments oversized semantic chunks with unique deterministic IDs and line overlap', async () => {
    const body = Array.from({ length: 16 }, (_, index) => `  const value${index} = ${index};`).join('\n');
    const file = makeScannedFile(
      'src/oversized.ts',
      'typescript',
      `export function oversized() {\n${body}\n  return value15;\n}\n`
    );
    const first = await chunkFile(file, 'sample', { maxChars: 90, overlapLines: 1 });
    const second = await chunkFile(file, 'sample', { maxChars: 90, overlapLines: 1 });
    const segments = first.filter(chunk => chunk.symbol === 'oversized');

    expect(segments.length).toBeGreaterThan(2);
    expect(segments.every(chunk => chunk.chunkType === 'function-segment')).toBe(true);
    expect(new Set(segments.map(chunk => chunk.id)).size).toBe(segments.length);
    expect(first.map(chunk => chunk.id)).toEqual(second.map(chunk => chunk.id));
    expect((segments[1]?.startLine ?? 0)).toBeLessThanOrEqual(segments[0]?.endLine ?? -1);
  });
});

describe('Markdown and JSON chunking', () => {
  it('builds Markdown heading hierarchy while ignoring headings inside fences', async () => {
    const file = makeScannedFile(
      'docs/auth.md',
      'markdown',
      [
        'Introductory preamble.',
        '',
        '# Authentication',
        'Overview.',
        '```md',
        '# Not a real heading',
        '```',
        '## Refresh tokens',
        'Details.',
        '### Rotation',
        'More details.',
        ''
      ].join('\n')
    );
    const chunks = await chunkFile(file, 'sample');

    expect(chunks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ symbol: 'preamble', chunkType: 'markdown-preamble', startLine: 1, endLine: 2 }),
        expect.objectContaining({ symbol: 'Authentication', qualifiedSymbol: 'Authentication' }),
        expect.objectContaining({
          symbol: 'Refresh tokens',
          parentSymbol: 'Authentication',
          qualifiedSymbol: 'Authentication > Refresh tokens'
        }),
        expect.objectContaining({
          symbol: 'Rotation',
          parentSymbol: 'Authentication > Refresh tokens',
          qualifiedSymbol: 'Authentication > Refresh tokens > Rotation'
        })
      ])
    );
    expect(chunks.some(chunk => chunk.symbol === 'Not a real heading')).toBe(false);
  });

  it('ignores nested shorter code fences inside longer Markdown fences', async () => {
    const file = makeScannedFile(
      'docs/nested.md',
      'markdown',
      [
        '# Outer Section',
        '````md',
        '```ts',
        '# Heading Inside Nested Fence',
        '```',
        '# Still Inside Outer Fence',
        '````',
        '## Real Subsection',
        'Body text.',
        ''
      ].join('\n')
    );
    const chunks = await chunkFile(file, 'sample');

    expect(chunks.map(chunk => chunk.symbol)).toEqual(['Outer Section', 'Real Subsection']);
  });

  it('creates one structural chunk per top-level JSON property', async () => {
    const file = makeScannedFile(
      'config/policy.json',
      'json',
      [
        '{',
        '  "authentication": {',
        '    "enabled": true',
        '  },',
        '  "retryPolicy": {',
        '    "attempts": 3',
        '  }',
        '}',
        ''
      ].join('\n')
    );
    const chunks = await chunkFile(file, 'sample');

    expect(chunks.map(chunk => chunk.symbol)).toEqual(['authentication', 'retryPolicy']);
    expect(chunks[0]).toMatchObject({ chunkType: 'json-property', startLine: 2, endLine: 4 });
    expect(chunks[1]).toMatchObject({ chunkType: 'json-property', startLine: 5, endLine: 9 });
    expect(chunks[1]?.searchText).toContain('retry Policy');
  });
});

describe('fallback chunking', () => {
  it('uses bounded overlapping line blocks for unsupported languages', async () => {
    const file = makeScannedFile('notes/readme.txt', 'text', 'aaaa\nbbbb\ncccc\ndddd');
    const chunks = await chunkFile(file, 'sample', { maxChars: 11, overlapLines: 1 });

    expect(chunks.map(chunk => [chunk.startLine, chunk.endLine])).toEqual([
      [1, 2],
      [2, 3],
      [3, 4]
    ]);
    expect(chunks.every(chunk => chunk.chunkType === 'line-block')).toBe(true);
  });

  it('hard-bounds chunks when one source line exceeds the configured maximum', async () => {
    const content = 'x'.repeat(137);
    const file = makeScannedFile('notes/long-line.txt', 'text', content);
    const chunks = await chunkFile(file, 'sample', { maxChars: 32, overlapLines: 1 });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every(chunk => chunk.content.length <= 32)).toBe(true);
    expect(chunks.map(chunk => chunk.content).join('')).toBe(content);
  });

  it('fails safely to line chunks for malformed JSON', async () => {
    const file = makeScannedFile('config/broken.json', 'json', '{\n  "bad": true,\n');
    const chunks = await chunkFile(file, 'sample', { maxChars: 100, overlapLines: 1 });

    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ chunkType: 'line-block', startLine: 1, endLine: 3 });
  });

  it('publishes a deterministic SHA-256 chunker fingerprint', () => {
    expect(chunkerFingerprint()).toMatch(/^[a-f0-9]{64}$/u);
    expect(chunkerFingerprint()).toBe(chunkerFingerprint());
  });
});
