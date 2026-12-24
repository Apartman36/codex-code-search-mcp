import { constants, type Stats } from 'node:fs';
import { lstat, open, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import createIgnore, { type Ignore } from 'ignore';
import { minimatch } from 'minimatch';
import { DEFAULT_MAX_FILES, DEFAULT_MAX_TOTAL_SOURCE_BYTES } from '../constants.js';
import type { ScannedFile } from '../types.js';
import { detectLanguage, isTestPath } from '../parsing/language.js';
import { assertInsideRoot, relativePathKey } from '../security/paths.js';
import { sha256 } from '../utils/hash.js';
import { CodeSearchError } from '../utils/errors.js';

const HARD_EXCLUDED_DIRECTORIES = new Set([
  '.cache',
  '.code-search',
  '.git',
  '.hg',
  '.next',
  '.nuxt',
  '.svn',
  'build',
  'coverage',
  'dist',
  'indexes',
  'models',
  'node_modules',
  'research-repositories',
  'target',
  'vendor'
]);

const HARD_EXCLUDED_NAMES = [
  /^\.env(?:\..+)?$/iu,
  /^\.netrc$/iu,
  /^\.npmrc$/iu,
  /^\.pypirc$/iu,
  /^credentials(?:\..+)?$/iu,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/iu
];

const HARD_EXCLUDED_EXTENSIONS = new Set(['.key', '.map', '.p12', '.pem', '.pfx']);

interface IgnoreScope {
  base: string;
  matcher: Ignore;
  kind: 'code-search' | 'git';
}

export interface ScanOptions {
  maxFileBytes: number;
  maxFiles?: number;
  maxTotalSourceBytes?: number;
  include?: string[];
  exclude?: string[];
  excludedAbsoluteRoots?: string[];
  signal?: AbortSignal;
}

export interface ScanStats {
  visitedFiles: number;
  indexedFiles: number;
  skippedIgnored: number;
  skippedBinary: number;
  skippedLarge: number;
  skippedMinified: number;
  skippedSymlink: number;
  skippedUnreadable: number;
  indexedBytes: number;
}

export interface ScanResult {
  root: string;
  files: ScannedFile[];
  stats: ScanStats;
}

function emptyStats(): ScanStats {
  return {
    visitedFiles: 0,
    indexedFiles: 0,
    skippedIgnored: 0,
    skippedBinary: 0,
    skippedLarge: 0,
    skippedMinified: 0,
    skippedSymlink: 0,
    skippedUnreadable: 0,
    indexedBytes: 0
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw signal.reason ?? new Error('Scan cancelled.');
}

function isHardExcluded(relativePath: string, directory: boolean): boolean {
  const normalized = relativePath.replaceAll('\\', '/');
  const name = basename(normalized);
  if (directory && HARD_EXCLUDED_DIRECTORIES.has(name.toLowerCase())) return true;
  if (!directory && HARD_EXCLUDED_NAMES.some(pattern => pattern.test(name))) return true;
  const extension = extname(name).toLowerCase();
  return HARD_EXCLUDED_EXTENSIONS.has(extension) || name.toLowerCase().endsWith('.min.js');
}

function matchesGlobs(relativePath: string, include: string[] | undefined, exclude: string[] | undefined): boolean {
  const normalized = relativePath.replaceAll('\\', '/');
  if (exclude?.some(pattern => minimatch(normalized, pattern, { dot: true, nocase: process.platform === 'win32' }))) {
    return false;
  }
  return include === undefined || include.length === 0
    ? true
    : include.some(pattern => minimatch(normalized, pattern, { dot: true, nocase: process.platform === 'win32' }));
}

function ignoredByScopes(relativePath: string, directory: boolean, scopes: IgnoreScope[]): boolean {
  const normalized = relativePath.replaceAll('\\', '/');
  let gitIgnored = false;
  let codeSearchIgnored = false;
  for (const scope of scopes) {
    if (scope.base !== '' && normalized !== scope.base && !normalized.startsWith(`${scope.base}/`)) continue;
    const scopedPath = scope.base === '' ? normalized : normalized.slice(scope.base.length + 1);
    if (scopedPath.length === 0) continue;
    const result = scope.matcher.test(`${scopedPath}${directory ? '/' : ''}`);
    if (scope.kind === 'git') {
      if (result.ignored) gitIgnored = true;
      if (result.unignored) gitIgnored = false;
    } else {
      if (result.ignored) codeSearchIgnored = true;
      if (result.unignored) codeSearchIgnored = false;
    }
  }
  return gitIgnored || codeSearchIgnored;
}

async function loadLocalIgnoreScopes(root: string, directoryPath: string): Promise<IgnoreScope[]> {
  const scopes: IgnoreScope[] = [];
  for (const [filename, kind] of [
    ['.gitignore', 'git'],
    ['.code-search-ignore', 'code-search']
  ] as const) {
    try {
      const patterns = await readFile(join(directoryPath, filename), 'utf8');
      const base = relative(root, directoryPath).replaceAll('\\', '/');
      scopes.push({ base, matcher: createIgnore().add(patterns), kind });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw error;
    }
  }
  return scopes;
}

function looksBinary(buffer: Buffer): boolean {
  if (buffer.includes(0)) return true;
  let suspicious = 0;
  for (const byte of buffer) {
    if (byte < 7 || (byte > 13 && byte < 32)) suspicious += 1;
  }
  return buffer.length > 0 && suspicious / buffer.length > 0.02;
}

function looksMinified(content: string): boolean {
  const lines = content.split(/\r?\n/u);
  if (lines.length === 0) return false;
  let maximum = 0;
  for (const line of lines) {
    if (line.length > maximum) maximum = line.length;
  }
  return maximum > 20_000 || (lines.length <= 4 && content.length / lines.length > 1_500);
}

function isInsideOrEqual(root: string, candidate: string): boolean {
  const fromRoot = relative(resolve(root), resolve(candidate));
  return fromRoot === '' || (!fromRoot.startsWith(`..${sep}`) && fromRoot !== '..' && !isAbsolute(fromRoot));
}

function sameFileIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.isFile() === right.isFile();
}

async function readTextFile(
  root: string,
  path: string,
  maxBytes: number
): Promise<{ content: string | null; tooLarge: boolean }> {
  const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;
  const handle = await open(path, flags);
  try {
    const canonicalPath = await realpath(path);
    assertInsideRoot(root, canonicalPath);
    const info = await handle.stat();
    const pathInformation = await stat(canonicalPath);
    if (!sameFileIdentity(info, pathInformation)) {
      throw new CodeSearchError('FILE_IDENTITY_CHANGED', 'File identity changed while scanner opened it.');
    }
    if (!info.isFile()) return { content: null, tooLarge: false };
    if (info.size > maxBytes) return { content: null, tooLarge: true };

    const buffers: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total + 1));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return { content: null, tooLarge: true };
      buffers.push(buffer.subarray(0, bytesRead));
    }
    const bytes = Buffer.concat(buffers, total);
    if (looksBinary(bytes)) {
      return { content: null, tooLarge: false };
    }
    const finalCanonicalPath = await realpath(path);
    assertInsideRoot(root, finalCanonicalPath);
    const finalInformation = await stat(finalCanonicalPath);
    if (!sameFileIdentity(info, finalInformation)) {
      throw new CodeSearchError('FILE_IDENTITY_CHANGED', 'File identity changed while scanner read it.');
    }
    const content = bytes.toString('utf8');
    let replacements = 0;
    for (let index = 0; index < content.length; index += 1) {
      if (content.charCodeAt(index) === 0xfffd) replacements += 1;
    }
    return {
      content: replacements > Math.max(3, content.length * 0.01) ? null : content,
      tooLarge: false
    };
  } finally {
    await handle.close();
  }
}

export async function scanCodebase(rootInput: string, options: ScanOptions): Promise<ScanResult> {
  const root = await realpath(resolve(rootInput));
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxTotalSourceBytes = options.maxTotalSourceBytes ?? DEFAULT_MAX_TOTAL_SOURCE_BYTES;
  if (
    !Number.isSafeInteger(maxFiles) || maxFiles < 1 ||
    !Number.isSafeInteger(maxTotalSourceBytes) || maxTotalSourceBytes < 1
  ) {
    throw new Error('Aggregate scan limits must be positive safe integers.');
  }
  const excludedRoots = await Promise.all(
    (options.excludedAbsoluteRoots ?? []).map(async excluded => {
      const absolute = resolve(excluded);
      return realpath(absolute).catch(() => absolute);
    })
  );
  const files: ScannedFile[] = [];
  const stats = emptyStats();

  const walk = async (directoryPath: string, inheritedScopes: IgnoreScope[]): Promise<void> => {
    throwIfAborted(options.signal);
    const localScopes = await loadLocalIgnoreScopes(root, directoryPath);
    const scopes = localScopes.length === 0 ? inheritedScopes : [...inheritedScopes, ...localScopes];

    let entries;
    try {
      entries = await readdir(directoryPath, { withFileTypes: true });
    } catch {
      stats.skippedUnreadable += 1;
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, 'en'));

    for (const entry of entries) {
      throwIfAborted(options.signal);
      const absolutePath = join(directoryPath, entry.name);
      const relativePath = relative(root, absolutePath).replaceAll('\\', '/');
      if (entry.isSymbolicLink()) {
        stats.skippedSymlink += 1;
        continue;
      }
      const directory = entry.isDirectory();
      if (
        excludedRoots.some(excluded => isInsideOrEqual(excluded, absolutePath)) ||
        isHardExcluded(relativePath, directory) ||
        ignoredByScopes(relativePath, directory, scopes)
      ) {
        stats.skippedIgnored += 1;
        continue;
      }
      if (directory) {
        await walk(absolutePath, scopes);
        continue;
      }
      if (!entry.isFile()) continue;
      stats.visitedFiles += 1;
      if (stats.visitedFiles > maxFiles) {
        throw new Error(`Repository exceeds the configured ${String(maxFiles)}-file scan limit.`);
      }
      if (!matchesGlobs(relativePath, options.include, options.exclude)) {
        stats.skippedIgnored += 1;
        continue;
      }
      try {
        const info = await lstat(absolutePath);
        if (info.size > options.maxFileBytes) {
          stats.skippedLarge += 1;
          continue;
        }
        const read = await readTextFile(root, absolutePath, options.maxFileBytes);
        if (read.tooLarge) {
          stats.skippedLarge += 1;
          continue;
        }
        if (read.content === null) {
          stats.skippedBinary += 1;
          continue;
        }
        const content = read.content;
        const contentBytes = Buffer.byteLength(content);
        if (stats.indexedBytes + contentBytes > maxTotalSourceBytes) {
          throw new CodeSearchError(
            'SCAN_SOURCE_LIMIT',
            `Repository exceeds the configured ${String(maxTotalSourceBytes)}-byte source limit.`
          );
        }
        if (looksMinified(content)) {
          stats.skippedMinified += 1;
          continue;
        }
        files.push({
          absolutePath,
          relativePath,
          pathKey: relativePathKey(relativePath),
          language: detectLanguage(relativePath),
          content,
          fileHash: sha256(content),
          size: info.size,
          modifiedAtMs: info.mtimeMs,
          isTest: isTestPath(relativePath)
        });
        stats.indexedBytes += contentBytes;
        stats.indexedFiles += 1;
      } catch (error) {
        if (error instanceof CodeSearchError && error.code === 'SCAN_SOURCE_LIMIT') throw error;
        stats.skippedUnreadable += 1;
      }
    }
  };

  await walk(root, []);
  files.sort((left, right) => left.pathKey.localeCompare(right.pathKey, 'en'));
  return { root, files, stats };
}
