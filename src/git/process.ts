import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CodeSearchError } from '../utils/errors.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const executableCandidates = new Map<string, Promise<string[]>>();

export interface GitCommandOptions {
  cwd: string;
  args: readonly string[];
  gitExecutable?: string;
  maxOutputBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface GitCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  overflowed: boolean;
  timedOut: boolean;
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
    GIT_LITERAL_PATHSPECS: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0'
  };
}

function isInsideOrEqual(root: string, candidate: string): boolean {
  const difference = relative(resolve(root), resolve(candidate));
  return difference === '' || (!difference.startsWith(`..${sep}`) && difference !== '..' && !isAbsolute(difference));
}

async function executablePathCandidates(): Promise<string[]> {
  const pathValue = process.env.PATH ?? '';
  const cacheKey = `${process.platform}\0${pathValue}`;
  let cached = executableCandidates.get(cacheKey);
  if (cached !== undefined) return cached;
  cached = (async () => {
    const names = process.platform === 'win32' ? ['git.exe'] : ['git'];
    const candidates: string[] = [];
    for (const entry of pathValue.split(delimiter)) {
      if (!isAbsolute(entry)) continue;
      for (const name of names) {
        const candidate = join(entry, name);
        try {
          const info = await stat(candidate);
          if (!info.isFile()) continue;
          if (process.platform !== 'win32') await access(candidate, constants.X_OK);
          candidates.push(await realpath(candidate));
        } catch {
          // Missing, inaccessible, and non-executable PATH entries are ignored.
        }
      }
    }
    return [...new Set(candidates)];
  })();
  executableCandidates.set(cacheKey, cached);
  return cached;
}

async function resolveTrustedGitExecutable(cwd: string, configured?: string): Promise<string> {
  if (configured !== undefined) {
    if (process.platform === 'win32' && /^(?:\\\\|\/\/|\\\\[?.]\\)/u.test(configured.trim())) {
      throw new CodeSearchError('UNSAFE_GIT_EXECUTABLE', 'UNC and Windows device Git executable paths are refused.');
    }
    if (!isAbsolute(configured)) {
      throw new CodeSearchError('UNSAFE_GIT_EXECUTABLE', 'Configured Git executable must be an absolute path.');
    }
    const canonical = await realpath(configured).catch(error => {
      throw new CodeSearchError('GIT_NOT_FOUND', 'Configured Git executable could not be resolved.', { cause: error });
    });
    if (process.platform === 'win32' && /^(?:\\\\|\/\/|\\\\[?.]\\)/u.test(canonical)) {
      throw new CodeSearchError('UNSAFE_GIT_EXECUTABLE', 'UNC and Windows device Git executable paths are refused.');
    }
    const info = await stat(canonical).catch(error => {
      throw new CodeSearchError('GIT_NOT_FOUND', 'Configured Git executable could not be inspected.', { cause: error });
    });
    if (!info.isFile()) {
      throw new CodeSearchError('UNSAFE_GIT_EXECUTABLE', 'Configured Git executable must be a regular file.');
    }
    if (process.platform !== 'win32') {
      await access(canonical, constants.X_OK).catch(error => {
        throw new CodeSearchError('UNSAFE_GIT_EXECUTABLE', 'Configured Git executable is not executable.', { cause: error });
      });
    }
    if (isInsideOrEqual(cwd, canonical)) {
      throw new CodeSearchError('UNSAFE_GIT_EXECUTABLE', 'Git executable inside the indexed repository is refused.');
    }
    return canonical;
  }
  const trusted = (await executablePathCandidates()).find(candidate => !isInsideOrEqual(cwd, candidate));
  if (trusted === undefined) {
    throw new CodeSearchError('GIT_NOT_FOUND', 'A trusted absolute Git executable was not found on PATH.');
  }
  return trusted;
}

/**
 * Execute Git without a shell. Repository-controlled text is always an argv
 * element and can never be interpreted as a command fragment.
 */
export async function runGit(options: GitCommandOptions): Promise<GitCommandResult> {
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new CodeSearchError('INVALID_GIT_OUTPUT_LIMIT', 'Git output limit must be a positive integer.');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new CodeSearchError('INVALID_GIT_TIMEOUT', 'Git timeout must be a positive integer.');
  }
  if (options.signal?.aborted === true) {
    throw new CodeSearchError('GIT_CANCELLED', 'Git history collection was cancelled.', {
      cause: options.signal.reason
    });
  }
  const cwd = await realpath(resolve(options.cwd)).catch(error => {
    throw new CodeSearchError('GIT_WORKTREE_NOT_FOUND', 'Git working directory could not be resolved.', { cause: error });
  });
  const gitExecutable = await resolveTrustedGitExecutable(cwd, options.gitExecutable);

  return new Promise<GitCommandResult>((resolve, reject) => {
    let settled = false;
    let overflowed = false;
    let timedOut = false;
    let capturedBytes = 0;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    const child = spawn(gitExecutable, [...options.args], {
      cwd,
      env: restrictedGitEnvironment(),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const stop = (): void => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    };

    const append = (target: Buffer[], chunk: Buffer): void => {
      if (overflowed) return;
      capturedBytes += chunk.byteLength;
      if (capturedBytes > maxOutputBytes) {
        overflowed = true;
        stop();
        return;
      }
      target.push(chunk);
    };

    child.stdout.on('data', (chunk: Buffer) => append(stdout, chunk));
    child.stderr.on('data', (chunk: Buffer) => append(stderr, chunk));

    const timeout = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    timeout.unref();

    const abort = (): void => stop();
    options.signal?.addEventListener('abort', abort, { once: true });

    child.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', abort);
      reject(new CodeSearchError('GIT_SPAWN_FAILED', 'Git could not be started.', { cause: error }));
    });

    child.once('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', abort);
      if (options.signal?.aborted === true) {
        reject(new CodeSearchError('GIT_CANCELLED', 'Git history collection was cancelled.', {
          cause: options.signal.reason
        }));
        return;
      }
      resolve({
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        exitCode: code ?? -1,
        overflowed,
        timedOut
      });
    });
  });
}

export function assertGitSucceeded(
  result: GitCommandResult,
  operation: string,
  allowedExitCodes: readonly number[] = [0]
): void {
  if (result.timedOut) {
    throw new CodeSearchError('GIT_TIMEOUT', `${operation} exceeded its time limit.`, { retryable: true });
  }
  if (result.overflowed) {
    throw new CodeSearchError('GIT_OUTPUT_LIMIT', `${operation} exceeded its output limit.`);
  }
  if (!allowedExitCodes.includes(result.exitCode)) {
    throw new CodeSearchError('GIT_COMMAND_FAILED', `${operation} failed with exit code ${result.exitCode}.`);
  }
}
