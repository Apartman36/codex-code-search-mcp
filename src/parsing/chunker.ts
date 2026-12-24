import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Language, Parser, type Node as SyntaxNode } from 'web-tree-sitter';
import {
  CHUNKER_SCHEMA_VERSION,
  DEFAULT_CHUNK_MAX_CHARS,
  DEFAULT_CHUNK_OVERLAP_LINES
} from '../constants.js';
import type { CodeChunk, ScannedFile } from '../types.js';
import { canonicalJson } from '../utils/canonical-json.js';
import { sha256 } from '../utils/hash.js';

const require = createRequire(import.meta.url);
const RUNTIME_WASM = require.resolve('web-tree-sitter/web-tree-sitter.wasm');
const GRAMMAR_ROOT = dirname(require.resolve('@vscode/tree-sitter-wasm'));
const PARSER_VERSION = 'web-tree-sitter@0.26.12+@vscode/tree-sitter-wasm@0.3.1';

const GRAMMARS: Readonly<Record<string, string>> = {
  javascript: 'tree-sitter-javascript.wasm',
  python: 'tree-sitter-python.wasm',
  tsx: 'tree-sitter-tsx.wasm',
  typescript: 'tree-sitter-typescript.wasm'
};

const SEMANTIC_TYPES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  javascript: {
    class_declaration: 'class',
    function_declaration: 'function',
    generator_function_declaration: 'function',
    lexical_declaration: 'constant',
    method_definition: 'method'
  },
  typescript: {
    abstract_class_declaration: 'class',
    class_declaration: 'class',
    enum_declaration: 'enum',
    function_declaration: 'function',
    generator_function_declaration: 'function',
    interface_declaration: 'interface',
    internal_module: 'namespace',
    lexical_declaration: 'constant',
    method_definition: 'method',
    module: 'module',
    type_alias_declaration: 'type'
  },
  tsx: {
    abstract_class_declaration: 'class',
    class_declaration: 'class',
    enum_declaration: 'enum',
    function_declaration: 'function',
    interface_declaration: 'interface',
    lexical_declaration: 'constant',
    method_definition: 'method',
    type_alias_declaration: 'type'
  },
  python: {
    class_definition: 'class',
    function_definition: 'function'
  }
};

interface RawChunk {
  symbol: string;
  qualifiedSymbol: string;
  parentSymbol: string;
  chunkType: string;
  startLine: number;
  endLine: number;
  content: string;
  comments: string;
  signature: string;
  segmentIndex?: number;
}

export interface ChunkOptions {
  maxChars?: number;
  overlapLines?: number;
}

let initialized: Promise<void> | null = null;
const languageCache = new Map<string, Promise<Language>>();

async function initializeParser(): Promise<void> {
  initialized ??= Parser.init({ locateFile: () => RUNTIME_WASM });
  try {
    await initialized;
  } catch (error) {
    initialized = null;
    throw error;
  }
}

async function loadLanguage(language: string): Promise<Language> {
  const grammar = GRAMMARS[language];
  if (grammar === undefined) throw new Error(`No Tree-sitter grammar configured for ${language}.`);
  let promise = languageCache.get(language);
  if (promise === undefined) {
    promise = Language.load(join(GRAMMAR_ROOT, grammar));
    languageCache.set(language, promise);
  }
  try {
    return await promise;
  } catch (error) {
    languageCache.delete(language);
    throw error;
  }
}

function nodeLines(node: SyntaxNode, lines: string[]): { startLine: number; endLine: number; content: string } {
  const startLine = node.startPosition.row + 1;
  const rawEnd = node.endPosition.row + (node.endPosition.column === 0 ? 0 : 1);
  const endLine = Math.max(startLine, rawEnd);
  return { startLine, endLine, content: lines.slice(startLine - 1, endLine).join('\n') };
}

function leadingComments(lines: string[], startLine: number): string {
  const collected: string[] = [];
  let blankSeen = false;
  for (let index = startLine - 2; index >= 0 && collected.length < 12; index -= 1) {
    const value = lines[index] ?? '';
    const trimmed = value.trim();
    if (trimmed === '') {
      if (blankSeen || collected.length > 0) break;
      blankSeen = true;
      continue;
    }
    if (!/^(?:\/\/|\/\*|\*|\*\/|#|'''|""")/u.test(trimmed)) break;
    collected.unshift(value);
  }
  return collected.join('\n');
}

function childText(node: SyntaxNode, field: string): string {
  return node.childForFieldName(field)?.text.trim() ?? '';
}

function findDescendant(node: SyntaxNode, types: ReadonlySet<string>): SyntaxNode | null {
  for (const child of node.namedChildren) {
    if (types.has(child.type)) return child;
    const nested = findDescendant(child, types);
    if (nested !== null) return nested;
  }
  return null;
}

function nodeSymbol(node: SyntaxNode): string {
  const named = childText(node, 'name');
  if (named.length > 0) return named;
  if (node.type === 'lexical_declaration') {
    const declarator = findDescendant(node, new Set(['variable_declarator']));
    if (declarator !== null) return childText(declarator, 'name');
  }
  return '';
}

function signatureFor(content: string, language: string): string {
  const lines = content.split('\n');
  const meaningful: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || /^(?:\/\/|\/\*|\*|#)/u.test(trimmed)) continue;
    meaningful.push(trimmed);
    if (
      (language === 'python' && trimmed.endsWith(':')) ||
      trimmed.includes('{') ||
      meaningful.join(' ').length >= 500
    ) {
      break;
    }
  }
  return meaningful.join(' ').replace(/\s+/gu, ' ').slice(0, 500);
}

function extractAstChunks(root: SyntaxNode, lines: string[], language: string): RawChunk[] {
  const semantic = SEMANTIC_TYPES[language] ?? {};
  const chunks: RawChunk[] = [];

  const visit = (node: SyntaxNode, symbolStack: string[]): void => {
    const chunkType = semantic[node.type];
    const symbol = chunkType === undefined ? '' : nodeSymbol(node);
    let nextStack = symbolStack;
    if (chunkType !== undefined && symbol.length > 0) {
      const location = nodeLines(node, lines);
      const parentSymbol = symbolStack.at(-1) ?? '';
      const qualifiedSymbol = [...symbolStack, symbol].join('.');
      chunks.push({
        symbol,
        qualifiedSymbol,
        parentSymbol,
        chunkType,
        startLine: location.startLine,
        endLine: location.endLine,
        content: location.content,
        comments: leadingComments(lines, location.startLine),
        signature: signatureFor(location.content, language)
      });
      if (chunkType === 'class' || chunkType === 'interface' || chunkType === 'module' || chunkType === 'namespace') {
        nextStack = [...symbolStack, symbol];
      }
    }
    for (const child of node.namedChildren) visit(child, nextStack);
  };

  visit(root, []);
  return chunks;
}

async function treeSitterChunks(file: ScannedFile): Promise<RawChunk[]> {
  await initializeParser();
  const parser = new Parser();
  try {
    parser.setLanguage(await loadLanguage(file.language));
    const tree = parser.parse(file.content);
    if (tree === null) return [];
    try {
      return extractAstChunks(tree.rootNode, file.content.split(/\r?\n/u), file.language);
    } finally {
      tree.delete();
    }
  } finally {
    parser.delete();
  }
}

function markdownChunks(file: ScannedFile): RawChunk[] {
  const lines = file.content.split(/\r?\n/u);
  const starts: Array<{ line: number; heading: string; level: number }> = [];
  let fenceChar = '';
  let fenceLength = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fenceMatch !== null) {
      const sequence = fenceMatch[1] ?? '';
      const marker = sequence[0] ?? '';
      const trailing = (fenceMatch[2] ?? '').trim();
      if (fenceChar === '') {
        if (!(marker === '`' && trailing.includes('`'))) {
          fenceChar = marker;
          fenceLength = sequence.length;
        }
        continue;
      }
      if (marker === fenceChar && sequence.length >= fenceLength && trailing === '') {
        fenceChar = '';
        fenceLength = 0;
      }
      continue;
    }
    if (fenceChar !== '') continue;
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (heading !== null) {
      starts.push({ line: index + 1, heading: heading[2] ?? 'section', level: heading[1]?.length ?? 1 });
    }
  }
  if (starts.length === 0) return [];
  const chunks: RawChunk[] = [];
  if ((starts[0]?.line ?? 1) > 1) {
    const endLine = (starts[0]?.line ?? 1) - 1;
    chunks.push({
      symbol: 'preamble',
      qualifiedSymbol: 'preamble',
      parentSymbol: '',
      chunkType: 'markdown-preamble',
      startLine: 1,
      endLine,
      content: lines.slice(0, endLine).join('\n'),
      comments: '',
      signature: ''
    });
  }
  const hierarchy: Array<{ level: number; heading: string }> = [];
  for (let index = 0; index < starts.length; index += 1) {
    const current = starts[index];
    if (current === undefined) continue;
    while ((hierarchy.at(-1)?.level ?? 0) >= current.level) hierarchy.pop();
    const parentSymbol = hierarchy.map(entry => entry.heading).join(' > ');
    hierarchy.push({ level: current.level, heading: current.heading });
    const endLine = (starts[index + 1]?.line ?? lines.length + 1) - 1;
    chunks.push({
      symbol: current.heading,
      qualifiedSymbol: hierarchy.map(entry => entry.heading).join(' > '),
      parentSymbol,
      chunkType: 'markdown-section',
      startLine: current.line,
      endLine,
      content: lines.slice(current.line - 1, endLine).join('\n'),
      comments: '',
      signature: lines[current.line - 1]?.trim() ?? ''
    });
  }
  return chunks;
}

function jsonChunks(file: ScannedFile): RawChunk[] {
  try {
    const value = JSON.parse(file.content) as unknown;
    if (value === null || Array.isArray(value) || typeof value !== 'object') return [];
  } catch {
    return [];
  }
  const lines = file.content.split(/\r?\n/u);
  const starts: Array<{ line: number; key: string }> = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? '';
    if (depth === 1 && !inString) {
      const match = /^\s*"((?:[^"\\]|\\.)+)"\s*:/u.exec(line);
      if (match !== null) starts.push({ line: lineIndex + 1, key: match[1] ?? 'property' });
    }
    for (const character of line) {
      if (inString) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === '"') inString = false;
      } else if (character === '"') inString = true;
      else if (character === '{' || character === '[') depth += 1;
      else if (character === '}' || character === ']') depth -= 1;
    }
  }
  return starts.map((current, index) => {
    const endLine = (starts[index + 1]?.line ?? lines.length + 1) - 1;
    return {
      symbol: current.key,
      qualifiedSymbol: current.key,
      parentSymbol: '',
      chunkType: 'json-property',
      startLine: current.line,
      endLine,
      content: lines.slice(current.line - 1, endLine).join('\n'),
      comments: '',
      signature: `"${current.key}":`
    };
  });
}

function lineChunks(file: ScannedFile, maxChars: number, overlapLines: number): RawChunk[] {
  const lines = file.content.split(/\r?\n/u);
  const chunks: RawChunk[] = [];
  let start = 0;
  while (start < lines.length) {
    const line = lines[start] ?? '';
    if (line.length > maxChars) {
      for (let offset = 0; offset < line.length; offset += maxChars) {
        const segmentEnd = Math.min(line.length, offset + maxChars);
        chunks.push({
          symbol: '',
          qualifiedSymbol: '',
          parentSymbol: '',
          chunkType: 'line-block',
          startLine: start + 1,
          endLine: start + 1,
          content: line.slice(offset, segmentEnd),
          comments: '',
          signature: ''
        });
      }
      start += 1;
      continue;
    }
    let end = start;
    let length = 0;
    while (end < lines.length && (length === 0 || length + (lines[end]?.length ?? 0) + 1 <= maxChars)) {
      length += (lines[end]?.length ?? 0) + 1;
      end += 1;
    }
    if (end === start) end += 1;
    chunks.push({
      symbol: '',
      qualifiedSymbol: '',
      parentSymbol: '',
      chunkType: 'line-block',
      startLine: start + 1,
      endLine: end,
      content: lines.slice(start, end).join('\n'),
      comments: '',
      signature: ''
    });
    if (end >= lines.length) break;
    start = Math.max(start + 1, end - overlapLines);
  }
  return chunks;
}

function splitOversized(raw: RawChunk, maxChars: number, overlapLines: number): RawChunk[] {
  if (raw.content.length <= maxChars) return [raw];
  const local: ScannedFile = {
    absolutePath: '',
    relativePath: '',
    pathKey: '',
    language: '',
    content: raw.content,
    fileHash: '',
    size: raw.content.length,
    modifiedAtMs: 0,
    isTest: false
  };
  return lineChunks(local, maxChars, overlapLines).map((segment, index) => ({
    ...raw,
    chunkType: `${raw.chunkType}-segment`,
    startLine: raw.startLine + segment.startLine - 1,
    endLine: raw.startLine + segment.endLine - 1,
    content: segment.content,
    qualifiedSymbol: `${raw.qualifiedSymbol}#${index + 1}`,
    segmentIndex: index
  }));
}

function identifierExpansion(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/[_./\\:-]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function finalize(file: ScannedFile, codebaseId: string, rawChunks: RawChunk[], maxChars: number, overlap: number): CodeChunk[] {
  const expanded = rawChunks.flatMap(raw => splitOversized(raw, maxChars, overlap));
  const ordinals = new Map<string, number>();
  return expanded.map(raw => {
    const identity = canonicalJson({
      codebaseId,
      pathKey: file.pathKey,
      language: file.language,
      chunkType: raw.chunkType,
      qualifiedSymbol: raw.qualifiedSymbol || `anonymous-${raw.startLine}`
    });
    const ordinal = ordinals.get(identity) ?? 0;
    ordinals.set(identity, ordinal + 1);
    const contentHash = sha256(raw.content);
    const segmentIndex = raw.segmentIndex ?? 0;
    const id = sha256(canonicalJson({ identity, ordinal, segmentIndex }));
    const snippet = raw.content.replace(/\s+/gu, ' ').trim().slice(0, 600);
    const searchText = [
      file.relativePath,
      identifierExpansion(file.relativePath),
      raw.symbol,
      identifierExpansion(raw.symbol),
      raw.qualifiedSymbol,
      identifierExpansion(raw.qualifiedSymbol),
      raw.signature,
      raw.comments,
      raw.content
    ]
      .filter(Boolean)
      .join('\n');
    return {
      id,
      codebaseId,
      relativePath: file.relativePath,
      pathKey: file.pathKey,
      fileHash: file.fileHash,
      contentHash,
      language: file.language,
      symbol: raw.symbol,
      qualifiedSymbol: raw.qualifiedSymbol,
      parentSymbol: raw.parentSymbol,
      chunkType: raw.chunkType,
      startLine: raw.startLine,
      endLine: raw.endLine,
      signature: raw.signature,
      comments: raw.comments,
      content: raw.content,
      snippet,
      searchText,
      isTest: file.isTest,
      parserVersion: PARSER_VERSION,
      chunkerSchemaVersion: CHUNKER_SCHEMA_VERSION,
      ordinal,
      segmentIndex
    };
  });
}

export async function chunkFile(file: ScannedFile, codebaseId: string, options: ChunkOptions = {}): Promise<CodeChunk[]> {
  const maxChars = options.maxChars ?? DEFAULT_CHUNK_MAX_CHARS;
  const overlap = options.overlapLines ?? DEFAULT_CHUNK_OVERLAP_LINES;
  let raw: RawChunk[] = [];
  try {
    if (GRAMMARS[file.language] !== undefined) raw = await treeSitterChunks(file);
    else if (file.language === 'markdown') raw = markdownChunks(file);
    else if (file.language === 'json') raw = jsonChunks(file);
  } catch {
    raw = [];
  }
  if (raw.length === 0) raw = lineChunks(file, maxChars, overlap);
  return finalize(file, codebaseId, raw, maxChars, overlap);
}

export function chunkerFingerprint(): string {
  return sha256(
    canonicalJson({
      schemaVersion: CHUNKER_SCHEMA_VERSION,
      parser: PARSER_VERSION,
      grammars: GRAMMARS,
      extractionVersion: 1
    })
  );
}
