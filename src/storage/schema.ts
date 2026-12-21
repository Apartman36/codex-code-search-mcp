import {
  Bool,
  Field,
  FixedSizeList,
  Float32,
  Int32,
  Schema,
  Utf8
} from 'apache-arrow';
import type { CodeChunk, GitHistoryRecord } from '../types.js';
import type { VectorRecord } from './types.js';

const text = (name: string): Field => new Field(name, new Utf8(), false);
const integer = (name: string): Field => new Field(name, new Int32(), false);
const boolean = (name: string): Field => new Field(name, new Bool(), false);

export const CHUNK_COLUMNS = [
  'id',
  'codebaseId',
  'relativePath',
  'pathKey',
  'fileHash',
  'contentHash',
  'language',
  'symbol',
  'qualifiedSymbol',
  'parentSymbol',
  'chunkType',
  'startLine',
  'endLine',
  'signature',
  'comments',
  'content',
  'snippet',
  'searchText',
  'isTest',
  'parserVersion',
  'chunkerSchemaVersion',
  'ordinal',
  'segmentIndex'
] as const;

export const GIT_COLUMNS = [
  'id',
  'codebaseId',
  'sha',
  'parentSha',
  'committedAt',
  'authorName',
  'authorEmail',
  'subject',
  'body',
  'changedPaths',
  'changeTypes',
  'excerpt',
  'commitType',
  'insertions',
  'deletions',
  'searchText'
] as const;

const chunkFields = (): Field[] => [
  text('id'),
  text('codebaseId'),
  text('relativePath'),
  text('pathKey'),
  text('fileHash'),
  text('contentHash'),
  text('language'),
  text('symbol'),
  text('qualifiedSymbol'),
  text('parentSymbol'),
  text('chunkType'),
  integer('startLine'),
  integer('endLine'),
  text('signature'),
  text('comments'),
  text('content'),
  text('snippet'),
  text('searchText'),
  boolean('isTest'),
  text('parserVersion'),
  integer('chunkerSchemaVersion'),
  integer('ordinal'),
  integer('segmentIndex')
];

export function lexicalSchema(): Schema {
  return new Schema(chunkFields(), new Map([['schema', 'code-chunk-v1']]));
}

export function vectorSchema(dimension: number): Schema {
  return new Schema(
    [
      ...chunkFields(),
      text('embeddingFingerprint'),
      new Field(
        'vector',
        new FixedSizeList(dimension, new Field('item', new Float32(), false)),
        false
      )
    ],
    new Map([
      ['schema', 'embedded-code-chunk-v1'],
      ['dimension', String(dimension)]
    ])
  );
}

export function gitHistorySchema(): Schema {
  return new Schema(
    [
      text('id'),
      text('codebaseId'),
      text('sha'),
      text('parentSha'),
      text('committedAt'),
      text('authorName'),
      text('authorEmail'),
      text('subject'),
      text('body'),
      text('changedPaths'),
      text('changeTypes'),
      text('excerpt'),
      text('commitType'),
      integer('insertions'),
      integer('deletions'),
      text('searchText')
    ],
    new Map([['schema', 'git-history-v1']])
  );
}

export function chunkToRow(chunk: CodeChunk): Record<string, unknown> {
  return { ...chunk };
}

export function vectorToRow(record: VectorRecord, fingerprintId: string): Record<string, unknown> {
  return {
    ...record.chunk,
    embeddingFingerprint: fingerprintId,
    vector: Float32Array.from(record.vector)
  };
}

export function gitHistoryToRow(record: GitHistoryRecord): Record<string, unknown> {
  return { ...record };
}

function requiredString(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== 'string') throw new Error(`Storage row is missing string field ${key}.`);
  return value;
}

function requiredNumber(row: Record<string, unknown>, key: string): number {
  const value = row[key];
  if (typeof value !== 'number') throw new Error(`Storage row is missing number field ${key}.`);
  return value;
}

function requiredBoolean(row: Record<string, unknown>, key: string): boolean {
  const value = row[key];
  if (typeof value !== 'boolean') throw new Error(`Storage row is missing boolean field ${key}.`);
  return value;
}

export function rowToChunk(value: unknown): CodeChunk {
  const row = value as Record<string, unknown>;
  return {
    id: requiredString(row, 'id'),
    codebaseId: requiredString(row, 'codebaseId'),
    relativePath: requiredString(row, 'relativePath'),
    pathKey: requiredString(row, 'pathKey'),
    fileHash: requiredString(row, 'fileHash'),
    contentHash: requiredString(row, 'contentHash'),
    language: requiredString(row, 'language'),
    symbol: requiredString(row, 'symbol'),
    qualifiedSymbol: requiredString(row, 'qualifiedSymbol'),
    parentSymbol: requiredString(row, 'parentSymbol'),
    chunkType: requiredString(row, 'chunkType'),
    startLine: requiredNumber(row, 'startLine'),
    endLine: requiredNumber(row, 'endLine'),
    signature: requiredString(row, 'signature'),
    comments: requiredString(row, 'comments'),
    content: requiredString(row, 'content'),
    snippet: requiredString(row, 'snippet'),
    searchText: requiredString(row, 'searchText'),
    isTest: requiredBoolean(row, 'isTest'),
    parserVersion: requiredString(row, 'parserVersion'),
    chunkerSchemaVersion: requiredNumber(row, 'chunkerSchemaVersion'),
    ordinal: requiredNumber(row, 'ordinal'),
    segmentIndex: requiredNumber(row, 'segmentIndex')
  };
}

export function rowToGitHistory(value: unknown): GitHistoryRecord {
  const row = value as Record<string, unknown>;
  return {
    id: requiredString(row, 'id'),
    codebaseId: requiredString(row, 'codebaseId'),
    sha: requiredString(row, 'sha'),
    parentSha: requiredString(row, 'parentSha'),
    committedAt: requiredString(row, 'committedAt'),
    authorName: requiredString(row, 'authorName'),
    authorEmail: requiredString(row, 'authorEmail'),
    subject: requiredString(row, 'subject'),
    body: requiredString(row, 'body'),
    changedPaths: requiredString(row, 'changedPaths'),
    changeTypes: requiredString(row, 'changeTypes'),
    excerpt: requiredString(row, 'excerpt'),
    commitType: requiredString(row, 'commitType'),
    insertions: requiredNumber(row, 'insertions'),
    deletions: requiredNumber(row, 'deletions'),
    searchText: requiredString(row, 'searchText')
  };
}
