import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, open, readlink, realpath, stat } from 'node:fs/promises';
import { delimiter, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectHighConfidenceSecretKinds, sanitizeLogText } from '../src/security/redaction.js';

const BINARY_EXTENSIONS = new Set([
  '.gif', '.ico', '.jpeg', '.jpg', '.lance', '.onnx', '.pdf', '.png', '.webp', '.zip'
]);
const MAX_ENUMERATION_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 50_000;
const MAX_GIT_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_SCAN_BYTES = 128 * 1024 * 1024;
const MAX_DISPLAY_PATH_CHARS = 240;
const MAX_REPORTED_FINDINGS = 50;
const GIT_TIMEOUT_MS = 30_000;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const trustedGitExecutables = new Map<string, Promise<string>>();

interface GitOutput {
  stdout: Buffer;
}

interface StagedEntry {
  mode: string;
  objectId: string;
  path: string;
}

export interface SecretFinding {
  path: string;
  kinds: string[];
  source: 'index' | 'untracked';
}

export interface SecretCheckResult {
  findings: SecretFinding[];
  scannedBytes: number;
  scannedFiles: number;
}

class SecretCheckFailure extends Error {
  constructor() {
    super('Repository inputs could not be scanned safely within the configured limits.');
    this.name = 'SecretCheckFailure';
  }
}

function failClosed(): never {
  throw new SecretCheckFailure();
}

function restrictedGitEnvironment(): NodeJS.ProcessEnv {
  const allowed = new Set([
    'appdata',
    'comspec',
    'home',
    'homedrive',
    'homepath',
    'lang',
    'lc_all',
    'localappdata',
    'path',
    'pathext',
    'systemroot',
    'temp',
    'tmp',
    'tmpdir',
    'userprofile'
  ]);
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => allowed.has(name.toLocaleLowerCase('en-US')))
  );
  return {
    ...environment,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0'
  };
}

function insideOrEqual(root: string, candidate: string): boolean {
  const difference = relative(resolve(root), resolve(candidate));
  return difference === ''
    || (!difference.startsWith(`..${sep}`) && difference !== '..' && !isAbsolute(difference));
}

async function trustedGitExecutable(root: string): Promise<string> {
  const pathValue = process.env.PATH ?? '';
  const cacheKey = `${process.platform}\0${root}\0${pathValue}`;
  let cached = trustedGitExecutables.get(cacheKey);
  if (cached !== undefined) return cached;
  cached = (async () => {
    const names = process.platform === 'win32' ? ['git.exe'] : ['git'];
    for (const entry of pathValue.split(delimiter)) {
      if (!isAbsolute(entry)) continue;
      for (const name of names) {
        const candidate = join(entry, name);
        try {
          const info = await stat(candidate);
          if (!info.isFile()) continue;
          if (process.platform !== 'win32') await access(candidate, constants.X_OK);
          const canonical = await realpath(candidate);
          if (!insideOrEqual(root, canonical)) return canonical;
        } catch {
          // Missing, inaccessible, and non-executable PATH entries are ignored.
        }
      }
    }
    return failClosed();
  })();
  trustedGitExecutables.set(cacheKey, cached);
  return cached;
}

async function runGit(
  root: string,
  args: readonly string[],
  options: { input?: Buffer; maxOutputBytes: number }
): Promise<GitOutput> {
  const hasInput = options.input !== undefined && options.input.byteLength > 0;
  const input = options.input ?? Buffer.alloc(0);
  if (input.byteLength > MAX_GIT_INPUT_BYTES) failClosed();
  const executable = await trustedGitExecutable(root);
  return new Promise((resolveResult, reject) => {
    let capturedBytes = 0;
    let inputFailed = false;
    let overflowed = false;
    let settled = false;
    let timedOut = false;
    const stdout: Buffer[] = [];
    const child = spawn(
      executable,
      [
        '-c',
        `safe.directory=${root.replaceAll('\\', '/')}`,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.untrackedCache=false',
        '--no-pager',
        ...args
      ],
      {
        cwd: root,
        env: restrictedGitEnvironment(),
        shell: false,
        windowsHide: true,
        stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe']
      }
    );
    const stop = (): void => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    };
    const account = (chunk: Buffer, retain: boolean): void => {
      if (overflowed) return;
      capturedBytes += chunk.byteLength;
      if (capturedBytes > options.maxOutputBytes) {
        overflowed = true;
        stop();
        return;
      }
      if (retain) stdout.push(chunk);
    };
    child.stdout?.on('data', (chunk: Buffer) => account(chunk, true));
    child.stderr?.on('data', (chunk: Buffer) => account(chunk, false));
    if (hasInput && child.stdin) {
      child.stdin.on('error', () => {
        inputFailed = true;
        stop();
      });
      child.stdin.end(input);
    }
    const timeout = setTimeout(() => {
      timedOut = true;
      stop();
    }, GIT_TIMEOUT_MS);
    timeout.unref();
    child.once('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(new SecretCheckFailure());
    });
    child.once('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code !== 0 || inputFailed || overflowed || timedOut) {
        reject(new SecretCheckFailure());
        return;
      }
      resolveResult({ stdout: Buffer.concat(stdout) });
    });
  });
}

function nulRecords(output: Buffer): string[] {
  const decoded = output.toString('utf8');
  if (decoded.includes('\uFFFD')) failClosed();
  const records = decoded.split('\0');
  if (records.at(-1) !== '') failClosed();
  records.pop();
  return records;
}

function relevantPath(path: string): boolean {
  return !BINARY_EXTENSIONS.has(extname(path).toLowerCase());
}

function parseStagedEntries(output: Buffer): StagedEntry[] {
  const entries: StagedEntry[] = [];
  for (const record of nulRecords(output)) {
    const separator = record.indexOf('\t');
    if (separator < 0) failClosed();
    const metadata = record.slice(0, separator).match(/^([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-3])$/u);
    if (metadata === null) failClosed();
    if (metadata[3] !== '0') failClosed();
    const path = record.slice(separator + 1);
    if (path.length === 0) failClosed();
    const mode = metadata[1];
    const objectId = metadata[2];
    if (mode === undefined || objectId === undefined || !OBJECT_ID.test(objectId)) failClosed();
    entries.push({ mode, objectId, path });
  }
  return entries;
}

function batchInput(objectIds: readonly string[]): Buffer {
  if (objectIds.length === 0) return Buffer.alloc(0);
  const input = Buffer.from(`${objectIds.join('\n')}\n`, 'ascii');
  if (input.byteLength > MAX_GIT_INPUT_BYTES) failClosed();
  return input;
}

async function blobSizes(root: string, objectIds: readonly string[]): Promise<Map<string, number>> {
  if (objectIds.length === 0) return new Map();
  const result = await runGit(root, ['cat-file', '--batch-check'], {
    input: batchInput(objectIds),
    maxOutputBytes: MAX_BATCH_METADATA_BYTES
  });
  const lines = result.stdout.toString('ascii').split('\n');
  if (lines.at(-1) !== '') failClosed();
  lines.pop();
  if (lines.length !== objectIds.length) failClosed();
  const sizes = new Map<string, number>();
  for (const [index, line] of lines.entries()) {
    const match = line.match(/^([0-9a-f]{40}|[0-9a-f]{64}) blob ([0-9]+)$/u);
    const expected = objectIds[index];
    if (match === null || expected === undefined || match[1] !== expected) failClosed();
    const size = Number(match[2]);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) failClosed();
    sizes.set(expected, size);
  }
  return sizes;
}

function blockingKinds(content: Buffer): string[] {
  return detectHighConfidenceSecretKinds(content.toString('utf8'));
}

async function scanStagedBlobs(
  root: string,
  entries: readonly StagedEntry[],
  findings: SecretFinding[]
): Promise<{ scannedBytes: number; scannedFiles: number }> {
  const pathsByObjectId = new Map<string, string[]>();
  for (const entry of entries) {
    if (entry.mode === '160000' || !relevantPath(entry.path)) continue;
    const paths = pathsByObjectId.get(entry.objectId) ?? [];
    paths.push(entry.path);
    pathsByObjectId.set(entry.objectId, paths);
  }
  const objectIds = [...pathsByObjectId.keys()];
  const sizes = await blobSizes(root, objectIds);
  const totalBytes = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  if (!Number.isSafeInteger(totalBytes) || totalBytes > MAX_TOTAL_SCAN_BYTES) failClosed();
  if (objectIds.length === 0) return { scannedBytes: 0, scannedFiles: 0 };
  const maxOutputBytes = totalBytes + (objectIds.length * 160) + 1;
  const result = await runGit(root, ['cat-file', '--batch'], {
    input: batchInput(objectIds),
    maxOutputBytes
  });
  let offset = 0;
  let scannedFiles = 0;
  for (const objectId of objectIds) {
    const lineEnd = result.stdout.indexOf(0x0a, offset);
    if (lineEnd < offset || lineEnd - offset > 160) failClosed();
    const header = result.stdout.subarray(offset, lineEnd).toString('ascii');
    const match = header.match(/^([0-9a-f]{40}|[0-9a-f]{64}) blob ([0-9]+)$/u);
    const expectedSize = sizes.get(objectId);
    if (match === null || match[1] !== objectId || expectedSize === undefined || Number(match[2]) !== expectedSize) {
      failClosed();
    }
    const contentStart = lineEnd + 1;
    const contentEnd = contentStart + expectedSize;
    if (contentEnd >= result.stdout.byteLength || result.stdout[contentEnd] !== 0x0a) failClosed();
    const kinds = blockingKinds(result.stdout.subarray(contentStart, contentEnd));
    const paths = pathsByObjectId.get(objectId);
    if (paths === undefined) failClosed();
    scannedFiles += paths.length;
    if (kinds.length > 0) {
      for (const path of paths) findings.push({ path, kinds: [...kinds], source: 'index' });
    }
    offset = contentEnd + 1;
  }
  if (offset !== result.stdout.byteLength) failClosed();
  return { scannedBytes: totalBytes, scannedFiles };
}

function containedWorkingPath(root: string, path: string): string {
  if (path.length === 0 || path.includes('\0') || isAbsolute(path)) failClosed();
  const candidate = resolve(root, path);
  const difference = relative(root, candidate);
  if (difference === '..' || difference.startsWith(`..${sep}`) || isAbsolute(difference)) failClosed();
  return candidate;
}

async function readBoundedRegularFile(path: string): Promise<Buffer> {
  const flags = process.platform === 'win32'
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW;
  const handle = await open(path, flags).catch(() => failClosed());
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES) failClosed();
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= MAX_FILE_BYTES) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, (MAX_FILE_BYTES + 1) - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_FILE_BYTES) failClosed();
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readUntrackedPath(root: string, path: string): Promise<Buffer> {
  const candidate = containedWorkingPath(root, path);
  const info = await lstat(candidate).catch(() => failClosed());
  if (info.isSymbolicLink()) {
    const target = await readlink(candidate).catch(() => failClosed());
    const content = Buffer.from(target, 'utf8');
    if (content.byteLength > MAX_FILE_BYTES) failClosed();
    return content;
  }
  if (!info.isFile() || info.size > MAX_FILE_BYTES) failClosed();
  return readBoundedRegularFile(candidate);
}

async function scanUntrackedFiles(
  root: string,
  paths: readonly string[],
  initialBytes: number,
  findings: SecretFinding[]
): Promise<{ scannedBytes: number; scannedFiles: number }> {
  let scannedBytes = initialBytes;
  let scannedFiles = 0;
  for (const path of paths) {
    if (!relevantPath(path)) continue;
    const content = await readUntrackedPath(root, path);
    scannedBytes += content.byteLength;
    if (!Number.isSafeInteger(scannedBytes) || scannedBytes > MAX_TOTAL_SCAN_BYTES) failClosed();
    scannedFiles += 1;
    const kinds = blockingKinds(content);
    if (kinds.length > 0) findings.push({ path, kinds, source: 'untracked' });
  }
  return { scannedBytes, scannedFiles };
}

export function sanitizeFindingPath(path: string): string {
  const sanitizedControls = [...path].map(character => {
    const codePoint = character.codePointAt(0) ?? 0;
    const unsafe = codePoint <= 0x1f
      || (codePoint >= 0x7f && codePoint <= 0x9f)
      || (codePoint >= 0x202a && codePoint <= 0x202e)
      || (codePoint >= 0x2066 && codePoint <= 0x2069);
    return unsafe ? '?' : character;
  }).join('');
  return sanitizeLogText(sanitizedControls, MAX_DISPLAY_PATH_CHARS);
}

export async function checkRepositoryForSecrets(repositoryRoot: string): Promise<SecretCheckResult> {
  const root = await realpath(resolve(repositoryRoot)).catch(() => failClosed());
  const [stagedOutput, untrackedOutput] = await Promise.all([
    runGit(root, ['ls-files', '--stage', '-z'], { maxOutputBytes: MAX_ENUMERATION_BYTES }),
    runGit(root, ['ls-files', '--others', '--exclude-standard', '-z'], { maxOutputBytes: MAX_ENUMERATION_BYTES })
  ]);
  const staged = parseStagedEntries(stagedOutput.stdout);
  const untracked = nulRecords(untrackedOutput.stdout);
  if (staged.length + untracked.length > MAX_FILES) failClosed();
  const findings: SecretFinding[] = [];
  const stagedStats = await scanStagedBlobs(root, staged, findings);
  const untrackedStats = await scanUntrackedFiles(root, untracked, stagedStats.scannedBytes, findings);
  findings.sort((left, right) => left.path.localeCompare(right.path, 'en'));
  return {
    findings,
    scannedBytes: untrackedStats.scannedBytes,
    scannedFiles: stagedStats.scannedFiles + untrackedStats.scannedFiles
  };
}

async function main(): Promise<void> {
  const result = await checkRepositoryForSecrets(process.cwd());
  if (result.findings.length === 0) {
    console.error('Secret check passed: no known secret patterns found in the Git index or relevant untracked files.');
    return;
  }
  console.error('Potential secrets detected (values withheld):');
  for (const finding of result.findings.slice(0, MAX_REPORTED_FINDINGS)) {
    console.error(`${sanitizeFindingPath(finding.path)}: ${finding.kinds.join(', ')}`);
  }
  if (result.findings.length > MAX_REPORTED_FINDINGS) {
    console.error(`${String(result.findings.length - MAX_REPORTED_FINDINGS)} additional finding(s) withheld.`);
  }
  process.exitCode = 1;
}

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && resolve(entry) === resolve(fileURLToPath(import.meta.url));
}

if (isDirectInvocation()) {
  await main().catch(() => {
    console.error('Secret check failed safely: repository inputs could not be scanned; no values were printed.');
    process.exitCode = 2;
  });
}
