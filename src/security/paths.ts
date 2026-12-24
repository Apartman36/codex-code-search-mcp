import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { CodeSearchError } from '../utils/errors.js';
import { shortHash } from '../utils/hash.js';

export function pathKey(input: string): string {
  const normalized = resolve(input).normalize('NFC').replaceAll('\\', '/');
  return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized;
}

export function relativePathKey(input: string): string {
  const normalized = input.normalize('NFC').replaceAll('\\', '/').replace(/^\.\//u, '');
  return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized;
}

const WINDOWS_UNC_OR_DEVICE_PATH = /^(?:\\\\|\/\/|\\\\[?.]\\)/u;

export async function canonicalDirectory(input: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (process.platform === 'win32' && WINDOWS_UNC_OR_DEVICE_PATH.test(input.trim())) {
    throw new CodeSearchError(
      'NETWORK_PATH_REFUSED',
      'UNC and Windows device paths are refused; index a local drive path instead.'
    );
  }
  const absolute = resolve(input);
  const info = await stat(absolute);
  signal?.throwIfAborted();
  if (!info.isDirectory()) {
    throw new CodeSearchError('PATH_NOT_DIRECTORY', 'The requested codebase path is not a directory.');
  }
  const canonical = await realpath(absolute);
  signal?.throwIfAborted();
  if (process.platform === 'win32' && WINDOWS_UNC_OR_DEVICE_PATH.test(canonical)) {
    throw new CodeSearchError(
      'NETWORK_PATH_REFUSED',
      'UNC and Windows device paths are refused; index a local drive path instead.'
    );
  }
  return canonical;
}

export function assertInsideRoot(root: string, candidate: string): void {
  const fromRoot = relative(resolve(root), resolve(candidate));
  if (fromRoot === '' || (!fromRoot.startsWith(`..${sep}`) && fromRoot !== '..' && !isAbsolute(fromRoot))) {
    return;
  }
  throw new CodeSearchError('PATH_OUTSIDE_ROOT', 'The requested path resolves outside the indexed codebase root.');
}

export async function resolveExistingInsideRoot(root: string, requestedPath: string): Promise<string> {
  const rootReal = await realpath(root);
  const candidate = resolve(rootReal, requestedPath);
  assertInsideRoot(rootReal, candidate);
  const candidateReal = await realpath(candidate);
  assertInsideRoot(rootReal, candidateReal);
  return candidateReal;
}

export function safeCodebaseName(value: string): string {
  const cleaned = value
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 80);
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') {
    throw new CodeSearchError('INVALID_CODEBASE_NAME', 'Codebase name must contain a letter or number.');
  }
  return cleaned;
}

export function codebaseId(name: string, root: string): string {
  return `${safeCodebaseName(name)}-${shortHash(pathKey(root), 12)}`;
}
