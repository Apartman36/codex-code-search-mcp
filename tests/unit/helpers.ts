import type { CodeChunk, ScannedFile } from '../../src/types.js';
import { sha256 } from '../../src/utils/hash.js';

export function makeScannedFile(
  relativePath: string,
  language: string,
  content: string,
  overrides: Partial<ScannedFile> = {}
): ScannedFile {
  return {
    absolutePath: relativePath,
    relativePath,
    pathKey: relativePath.replaceAll('\\', '/'),
    language,
    content,
    fileHash: sha256(content),
    size: Buffer.byteLength(content),
    modifiedAtMs: 1,
    isTest: false,
    ...overrides
  };
}

export function makeChunk(overrides: Partial<CodeChunk> = {}): CodeChunk {
  const id = overrides.id ?? 'chunk-default';
  const relativePath = overrides.relativePath ?? `src/${id}.ts`;
  const content = overrides.content ?? `export function ${id}() { return true; }`;
  return {
    id,
    codebaseId: 'sample-codebase',
    relativePath,
    pathKey: overrides.pathKey ?? relativePath.replaceAll('\\', '/'),
    fileHash: 'file-hash',
    contentHash: sha256(content),
    language: 'typescript',
    symbol: id,
    qualifiedSymbol: id,
    parentSymbol: '',
    chunkType: 'function',
    startLine: 1,
    endLine: 5,
    signature: `function ${id}()`,
    comments: '',
    content,
    snippet: content,
    searchText: `${relativePath}\n${id}\n${content}`,
    isTest: false,
    parserVersion: 'test-parser',
    chunkerSchemaVersion: 1,
    ordinal: 0,
    segmentIndex: 0,
    ...overrides
  };
}
