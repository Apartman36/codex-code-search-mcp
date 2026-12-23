import { realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import type { GitHistoryRecord } from '../types.js';
import { sha256 } from '../utils/hash.js';
import { assertInsideRoot } from '../security/paths.js';
import { boundedRedactedGitText, redactGitHistoryText } from './redaction.js';
import { assertGitSucceeded, runGit } from './process.js';

const SHA_PATTERN = /^[0-9a-f]{40,64}$/u;

export interface GitHistoryCursor {
  schemaVersion: 1;
  lastCommit: string;
  collectedAt: string;
  scopeId?: string;
}

export interface CollectGitHistoryOptions {
  codebaseId: string;
  cursor?: GitHistoryCursor;
  maxCommits?: number;
  maxDiffCharacters?: number;
  maxPatchCaptureBytes?: number;
  maxCommitMessageCharacters?: number;
  maxChangedPaths?: number;
  includeAuthorName?: boolean;
  includeAuthorEmail?: boolean;
  gitExecutable?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface GitHistoryStats {
  enumeratedCommits: number;
  indexedCommits: number;
  redactedCommits: number;
  omittedDiffs: number;
}

export interface GitHistoryCollection {
  codebaseRoot: string;
  repositoryRoot: string;
  scopeId: string;
  head: string;
  mode: 'incremental' | 'rebuild' | 'unchanged';
  records: GitHistoryRecord[];
  cursor: GitHistoryCursor;
  truncated: boolean;
  remoteEmbeddingsUsed: false;
  stats: GitHistoryStats;
}

interface CommitMetadata {
  sha: string;
  parentSha: string;
  committedAt: string;
  authorName: string;
  authorEmail: string;
  subject: string;
  body: string;
}

interface ChangeSummary {
  paths: string[];
  types: string[];
  insertions: number;
  deletions: number;
}

interface RepositoryScope {
  codebaseRoot: string;
  repositoryRoot: string;
  pathspec: string;
}

function baseGitArgs(): string[] {
  return [
    '-c',
    'color.ui=false',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.quotepath=false',
    '-c',
    'core.untrackedCache=false',
    '-c',
    'i18n.logOutputEncoding=utf-8'
  ];
}

function positiveInteger(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Git history limits must be positive integers.');
  return Math.min(value, maximum);
}

async function git(
  root: string,
  args: readonly string[],
  options: CollectGitHistoryOptions,
  maxOutputBytes: number
) {
  return runGit({
    cwd: root,
    args: [...baseGitArgs(), ...args],
    maxOutputBytes,
    ...(options.gitExecutable === undefined ? {} : { gitExecutable: options.gitExecutable }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal })
  });
}

function validateSha(value: string, description: string): string {
  const normalized = value.trim().toLocaleLowerCase('en-US');
  if (!SHA_PATTERN.test(normalized)) throw new Error(`Git returned an invalid ${description}.`);
  return normalized;
}

async function resolveRepositoryScope(rootInput: string, options: CollectGitHistoryOptions): Promise<RepositoryScope> {
  const input = await realpath(rootInput);
  const result = await git(input, ['rev-parse', '--show-toplevel'], options, 64 * 1024);
  assertGitSucceeded(result, 'Resolving the Git repository root');
  const root = await realpath(result.stdout.trim());
  assertInsideRoot(root, input);
  const scopedPath = relative(root, input).replaceAll('\\', '/');
  return { codebaseRoot: input, repositoryRoot: root, pathspec: scopedPath.length === 0 ? '.' : scopedPath };
}

async function resolveHead(root: string, options: CollectGitHistoryOptions): Promise<string> {
  const result = await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'], options, 64 * 1024);
  if (result.exitCode === 0 && !result.timedOut && !result.overflowed) {
    return validateSha(result.stdout, 'HEAD');
  }
  if (result.timedOut || result.overflowed) assertGitSucceeded(result, 'Resolving Git HEAD');
  const symbolic = await git(root, ['symbolic-ref', '--quiet', 'HEAD'], options, 64 * 1024);
  if (symbolic.exitCode === 0 && !symbolic.timedOut && !symbolic.overflowed) return '';
  assertGitSucceeded(result, 'Resolving Git HEAD');
  return '';
}

async function cursorIsAncestor(root: string, cursor: GitHistoryCursor, head: string, options: CollectGitHistoryOptions) {
  if (!SHA_PATTERN.test(cursor.lastCommit)) return false;
  const exists = await git(root, ['cat-file', '-e', `${cursor.lastCommit}^{commit}`], options, 64 * 1024);
  if (exists.timedOut || exists.overflowed) assertGitSucceeded(exists, 'Checking the Git history cursor');
  if (exists.exitCode !== 0) return false;
  const result = await git(root, ['merge-base', '--is-ancestor', cursor.lastCommit, head], options, 64 * 1024);
  assertGitSucceeded(result, 'Checking Git history ancestry', [0, 1]);
  return result.exitCode === 0;
}

async function enumerateCommits(
  root: string,
  head: string,
  cursor: GitHistoryCursor | undefined,
  incremental: boolean,
  options: CollectGitHistoryOptions,
  maxCommits: number,
  pathspec: string
): Promise<{ commits: string[]; total: number; truncated: boolean }> {
  const range = incremental && cursor !== undefined ? `${cursor.lastCommit}..${head}` : head;
  const args = ['rev-list', `--max-count=${String(maxCommits + 1)}`, range, '--', pathspec];
  const result = await git(root, args, options, 4 * 1024 * 1024);
  assertGitSucceeded(result, 'Enumerating Git commits');
  const all = result.stdout
    .split(/\r?\n/u)
    .map(value => value.trim())
    .filter(value => value.length > 0)
    .map(value => validateSha(value, 'commit identifier'));
  const truncated = all.length > maxCommits;
  const selected = all.slice(0, maxCommits).reverse();
  return { commits: selected, total: all.length, truncated };
}

async function readMetadata(root: string, sha: string, options: CollectGitHistoryOptions): Promise<CommitMetadata> {
  const format = '%H%x00%P%x00%cI%x00%an%x00%ae%x00%s%x00%b%x00';
  const result = await git(root, ['show', '--no-patch', `--format=${format}`, sha, '--'], options, 2 * 1024 * 1024);
  assertGitSucceeded(result, 'Reading Git commit metadata');
  const fields = result.stdout.split('\0');
  const returnedSha = validateSha(fields[0] ?? '', 'commit identifier');
  if (returnedSha !== sha) throw new Error('Git returned metadata for an unexpected commit.');
  const parentSha = (fields[1] ?? '').trim().split(/\s+/u).filter(Boolean)[0] ?? '';
  if (parentSha.length > 0) validateSha(parentSha, 'parent identifier');
  return {
    sha,
    parentSha,
    committedAt: (fields[2] ?? '').trim(),
    authorName: fields[3] ?? '',
    authorEmail: fields[4] ?? '',
    subject: fields[5] ?? '',
    body: fields[6] ?? ''
  };
}

function parseNameStatus(output: string): { paths: string[]; types: string[] } {
  const fields = output.split('\0');
  const paths: string[] = [];
  const types: string[] = [];
  for (let index = 0; index < fields.length; ) {
    const status = fields[index]?.trim() ?? '';
    index += 1;
    if (status.length === 0) continue;
    const source = fields[index] ?? '';
    index += 1;
    if (source.length === 0) continue;
    types.push(status);
    paths.push(source);
    if (status.startsWith('R') || status.startsWith('C')) {
      const destination = fields[index] ?? '';
      index += 1;
      if (destination.length > 0) paths.push(destination);
    }
  }
  return { paths, types };
}

function parseNumstat(output: string): { insertions: number; deletions: number } {
  let insertions = 0;
  let deletions = 0;
  for (const entry of output.split('\0')) {
    const match = /^(\d+|-)\t(\d+|-)\t/u.exec(entry);
    if (match === null) continue;
    if (match[1] !== '-') insertions += Number.parseInt(match[1] ?? '0', 10);
    if (match[2] !== '-') deletions += Number.parseInt(match[2] ?? '0', 10);
  }
  return { insertions, deletions };
}

async function readChanges(
  root: string,
  sha: string,
  pathspec: string,
  options: CollectGitHistoryOptions
): Promise<ChangeSummary> {
  const renameMode = pathspec === '.' ? '-M' : '--no-renames';
  const common = ['diff-tree', '--root', '--no-commit-id', '-r', renameMode, '--no-ext-diff'];
  const statusResult = await git(root, [...common, '--name-status', '-z', sha, '--', pathspec], options, 4 * 1024 * 1024);
  assertGitSucceeded(statusResult, 'Reading changed Git paths');
  const statsResult = await git(root, [...common, '--numstat', '-z', sha, '--', pathspec], options, 4 * 1024 * 1024);
  assertGitSucceeded(statsResult, 'Reading Git change statistics');
  return { ...parseNameStatus(statusResult.stdout), ...parseNumstat(statsResult.stdout) };
}

async function readPatchExcerpt(
  root: string,
  sha: string,
  options: CollectGitHistoryOptions,
  pathspec: string,
  maxCharacters: number,
  maxCaptureBytes: number
): Promise<{ excerpt: string; findings: string[]; omitted: boolean }> {
  const result = await git(
    root,
    [
      'show',
      '--format=',
      '--patch',
      '--unified=2',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      pathspec === '.' ? '--find-renames' : '--no-renames',
      sha,
      '--',
      pathspec
    ],
    options,
    maxCaptureBytes
  );
  if (result.timedOut || result.overflowed) {
    return { excerpt: '<diff omitted: bounded collection limit>', findings: [], omitted: true };
  }
  assertGitSucceeded(result, 'Reading Git patch excerpt');
  const redacted = boundedRedactedGitText(result.stdout, maxCharacters);
  return { excerpt: redacted.text, findings: redacted.findings, omitted: false };
}

function classifyCommit(subject: string, changedPaths: readonly string[]): string {
  const conventional = /^([a-z][a-z0-9-]*)(?:\([^)]*\))?!?:/iu.exec(subject)?.[1];
  if (conventional !== undefined) return conventional.toLocaleLowerCase('en-US');
  if (/^merge\b/iu.test(subject)) return 'merge';
  if (/^revert\b/iu.test(subject)) return 'revert';
  if (changedPaths.length > 0 && changedPaths.every(path => /(?:^|\/)(?:test|tests|spec|specs)(?:\/|$)|\.(?:test|spec)\./iu.test(path))) {
    return 'test';
  }
  if (changedPaths.length > 0 && changedPaths.every(path => /(?:^|\/)(?:docs?|readme)|\.(?:md|mdx|rst)$/iu.test(path))) {
    return 'docs';
  }
  return 'other';
}

function toCodebaseRelativePath(repositoryRelativePath: string, pathspec: string): string {
  if (pathspec === '.') return repositoryRelativePath;
  const prefix = `${pathspec.replace(/\/$/u, '')}/`;
  return repositoryRelativePath.startsWith(prefix)
    ? repositoryRelativePath.slice(prefix.length)
    : '<outside-codebase>';
}

async function buildRecord(
  root: string,
  sha: string,
  pathspec: string,
  options: CollectGitHistoryOptions,
  limits: {
    maxChangedPaths: number;
    maxCommitMessageCharacters: number;
    maxDiffCharacters: number;
    maxPatchCaptureBytes: number;
  }
): Promise<{ record: GitHistoryRecord; redacted: boolean; omitted: boolean }> {
  const metadata = await readMetadata(root, sha, options);
  const changes = await readChanges(root, sha, pathspec, options);
  const patch = await readPatchExcerpt(root, sha, options, pathspec, limits.maxDiffCharacters, limits.maxPatchCaptureBytes);
  const rawMetadata = `${metadata.subject}\n${metadata.body}`;
  const redactedMetadata = boundedRedactedGitText(rawMetadata, limits.maxCommitMessageCharacters);
  const [subject = '', ...bodyParts] = redactedMetadata.text.split('\n');
  const selectedPaths = changes.paths
    .slice(0, limits.maxChangedPaths)
    .map(path => toCodebaseRelativePath(path, pathspec));
  const redactedPathResults = selectedPaths.map(path => boundedRedactedGitText(path, 2_048));
  const redactedPaths = redactedPathResults.map(result => result.text);
  if (changes.paths.length > selectedPaths.length) {
    redactedPaths.push(`<paths omitted: ${String(changes.paths.length - selectedPaths.length)}>`);
  }
  const redactedAuthorName = options.includeAuthorName === false
    ? null
    : redactGitHistoryText(metadata.authorName);
  const redactedAuthorEmail = options.includeAuthorEmail === true
    ? redactGitHistoryText(metadata.authorEmail)
    : null;
  const authorName = redactedAuthorName === null
    ? '<redacted:author-name>'
    : redactedAuthorName.text;
  const authorEmail = redactedAuthorEmail === null
    ? '<redacted:author-email>'
    : redactedAuthorEmail.text;
  const body = bodyParts.join('\n').trim();
  const changedPaths = redactedPaths.join('\n');
  const selectedTypes = changes.types.slice(0, limits.maxChangedPaths);
  const changeTypes = selectedTypes.join('\n');
  const searchText = [
    sha,
    subject,
    body,
    changedPaths,
    changeTypes,
    patch.excerpt,
    options.includeAuthorName === false ? '' : authorName
  ].filter(Boolean).join('\n');
  const findings = new Set([
    ...redactedMetadata.findings,
    ...patch.findings,
    ...redactedPathResults.flatMap(result => result.findings),
    ...(redactedAuthorName?.findings ?? []),
    ...(redactedAuthorEmail?.findings ?? [])
  ]);
  return {
    record: {
      id: sha256(`${options.codebaseId}\0git\0${sha}`),
      codebaseId: options.codebaseId,
      sha,
      parentSha: metadata.parentSha,
      committedAt: metadata.committedAt,
      authorName,
      authorEmail,
      subject,
      body,
      changedPaths,
      changeTypes,
      excerpt: patch.excerpt,
      commitType: classifyCommit(subject, redactedPaths),
      insertions: changes.insertions,
      deletions: changes.deletions,
      searchText
    },
    redacted: findings.size > 0,
    omitted: patch.omitted
  };
}

/**
 * Collect bounded, redacted Git records. This module never invokes an embedding
 * provider; callers receive lexical documents and must keep remote history
 * embedding behind a separate explicit-consent policy.
 */
export async function collectGitHistory(
  rootInput: string,
  options: CollectGitHistoryOptions
): Promise<GitHistoryCollection> {
  const maxCommits = positiveInteger(options.maxCommits, 250, 10_000);
  const maxDiffCharacters = positiveInteger(options.maxDiffCharacters, 24_000, 250_000);
  const maxPatchCaptureBytes = positiveInteger(options.maxPatchCaptureBytes, 2 * 1024 * 1024, 16 * 1024 * 1024);
  const maxCommitMessageCharacters = positiveInteger(options.maxCommitMessageCharacters, 12_000, 100_000);
  const maxChangedPaths = positiveInteger(options.maxChangedPaths, 500, 10_000);
  const scope = await resolveRepositoryScope(rootInput, options);
  const { codebaseRoot, repositoryRoot, pathspec } = scope;
  const scopeId = sha256(`${repositoryRoot}\0${pathspec}`);
  const head = await resolveHead(repositoryRoot, options);
  const cursor = options.cursor;
  const cursorMatchesScope = cursor?.scopeId === scopeId;
  const sameHead = cursorMatchesScope && cursor.lastCommit === head;
  if (sameHead) {
    return {
      codebaseRoot,
      repositoryRoot,
      scopeId,
      head,
      mode: 'unchanged',
      records: [],
      cursor: { schemaVersion: 1, lastCommit: head, collectedAt: new Date().toISOString(), scopeId },
      truncated: false,
      remoteEmbeddingsUsed: false,
      stats: { enumeratedCommits: 0, indexedCommits: 0, redactedCommits: 0, omittedDiffs: 0 }
    };
  }
  if (head.length === 0) {
    return {
      codebaseRoot,
      repositoryRoot,
      scopeId,
      head,
      mode: 'rebuild',
      records: [],
      cursor: { schemaVersion: 1, lastCommit: '', collectedAt: new Date().toISOString(), scopeId },
      truncated: false,
      remoteEmbeddingsUsed: false,
      stats: { enumeratedCommits: 0, indexedCommits: 0, redactedCommits: 0, omittedDiffs: 0 }
    };
  }

  const incremental = cursorMatchesScope && await cursorIsAncestor(repositoryRoot, cursor, head, options);
  const enumeration = await enumerateCommits(repositoryRoot, head, cursor, incremental, options, maxCommits, pathspec);
  const records: GitHistoryRecord[] = [];
  let redactedCommits = 0;
  let omittedDiffs = 0;
  for (const sha of enumeration.commits) {
    const built = await buildRecord(repositoryRoot, sha, pathspec, options, {
      maxChangedPaths,
      maxCommitMessageCharacters,
      maxDiffCharacters,
      maxPatchCaptureBytes
    });
    records.push(built.record);
    if (built.redacted) redactedCommits += 1;
    if (built.omitted) omittedDiffs += 1;
  }
  return {
    codebaseRoot,
    repositoryRoot,
    scopeId,
    head,
    mode: incremental ? 'incremental' : 'rebuild',
    records,
    cursor: { schemaVersion: 1, lastCommit: head, collectedAt: new Date().toISOString(), scopeId },
    truncated: enumeration.truncated,
    remoteEmbeddingsUsed: false,
    stats: {
      enumeratedCommits: enumeration.total,
      indexedCommits: records.length,
      redactedCommits,
      omittedDiffs
    }
  };
}
