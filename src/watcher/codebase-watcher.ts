import { isAbsolute, relative, resolve } from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import type { Stats } from 'node:fs';
import type { Logger } from '../logging/logger.js';
import { createLogger } from '../logging/logger.js';
import { canonicalDirectory, relativePathKey } from '../security/paths.js';
import { sanitizeLogText } from '../security/redaction.js';
import type {
  KnownPathFingerprint,
  WatchBatch,
  WatchChange,
  WatchPathFingerprint,
  WatchPathVerifier,
  WatcherHealth,
  WatcherLifecycle
} from './types.js';

type RawKind = 'add' | 'change' | 'unlink';

interface PendingEvent {
  kind: RawKind;
  relativePath: string;
  pathKey: string;
  observedAt: string;
}

export interface CodebaseWatcherOptions {
  debounceMs?: number;
  maxWaitMs?: number;
  awaitWriteFinishMs?: number;
  usePolling?: boolean;
  pollingIntervalMs?: number;
  shouldIgnore?: (relativePath: string, directory: boolean | undefined) => boolean;
  verifyPath?: WatchPathVerifier;
  knownFingerprint?: KnownPathFingerprint;
  onBatch: (batch: WatchBatch) => void | Promise<void>;
  onError?: (error: Error) => void;
  logger?: Logger;
}

const HARD_IGNORED_DIRECTORIES = new Set([
  '.cache',
  '.git',
  '.hg',
  '.next',
  '.nuxt',
  '.svn',
  '.code-search',
  'build',
  'node_modules',
  'dist',
  'coverage',
  'indexes',
  'models',
  'research-repositories',
  'target',
  'vendor'
]);

const IGNORE_CONTROL_FILES = new Set(['.gitignore', '.code-search-ignore']);

function integerOption(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`Watcher timing option must be an integer from ${String(minimum)} to ${String(maximum)}.`);
  }
  return value;
}

function normalizedRelative(root: string, input: string): string | null {
  const raw = isAbsolute(input) ? relative(root, input) : input;
  const normalized = raw.normalize('NFC').replaceAll('\\', '/').replace(/^\.\//u, '');
  if (normalized.length === 0 || normalized === '.') return '';
  if (normalized === '..' || normalized.startsWith('../') || isAbsolute(normalized)) return null;
  return normalized;
}

const HARD_IGNORED_SECRET_FILES = [
  /^\.env(?:\..+)?$/iu,
  /^\.netrc$/iu,
  /^\.npmrc$/iu,
  /^\.pypirc$/iu,
  /^credentials(?:\..+)?$/iu,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/iu
];

function defaultIgnored(relativePath: string, directory: boolean | undefined): boolean {
  if (relativePath.length === 0) return false;
  const segments = relativePath.split('/');
  if (segments.some(segment => HARD_IGNORED_DIRECTORIES.has(segment.toLocaleLowerCase('en-US')))) return true;
  const name = segments.at(-1)?.toLocaleLowerCase('en-US') ?? '';
  if (directory !== true && HARD_IGNORED_SECRET_FILES.some(pattern => pattern.test(name))) return true;
  if (directory === false && /\.(?:key|pem|p12|pfx)$/iu.test(name)) return true;
  return false;
}

function coalesceKind(previous: RawKind, incoming: RawKind): RawKind | null {
  if (previous === 'add' && incoming === 'change') return 'add';
  if (previous === 'add' && incoming === 'unlink') return null;
  if (previous === 'change' && incoming === 'unlink') return 'unlink';
  if (previous === 'unlink' && incoming === 'add') return 'change';
  return incoming;
}

function isIgnoreControlFile(relativePath: string): boolean {
  return IGNORE_CONTROL_FILES.has(relativePath.split('/').at(-1)?.toLocaleLowerCase('en-US') ?? '');
}

function changeSort(left: WatchChange, right: WatchChange): number {
  return left.pathKey.localeCompare(right.pathKey, 'en') || left.kind.localeCompare(right.kind, 'en');
}

function validFingerprint(value: WatchPathFingerprint | null | undefined): value is WatchPathFingerprint {
  return value !== null && value !== undefined && value.hash.length > 0
    && Number.isFinite(value.size) && value.size >= 0
    && Number.isFinite(value.modifiedAtMs) && value.modifiedAtMs >= 0;
}

/**
 * Chokidar provides low-latency hints only. Every delivered batch is expected
 * to be reconciled by the indexer before a new generation is activated.
 */
export class CodebaseWatcher {
  readonly #root: string;
  readonly #options: CodebaseWatcherOptions;
  readonly #logger: Logger;
  readonly #debounceMs: number;
  readonly #maxWaitMs: number;
  readonly #awaitWriteFinishMs: number;
  readonly #pollingIntervalMs: number;
  readonly #pending = new Map<string, PendingEvent>();
  readonly #reconcileReasons = new Set<string>();
  readonly #abortController = new AbortController();
  #watcher: FSWatcher | null = null;
  #lifecycle: WatcherLifecycle = 'starting';
  #ready = false;
  #debounceTimer: NodeJS.Timeout | null = null;
  #maxWaitTimer: NodeJS.Timeout | null = null;
  #flushChain: Promise<void> = Promise.resolve();
  #sequence = 0;
  #deliveredBatches = 0;
  #lastEventAt = '';
  #lastFlushAt = '';
  #lastError = '';
  #errorCount = 0;
  #closed = false;

  private constructor(root: string, options: CodebaseWatcherOptions) {
    this.#root = root;
    this.#options = options;
    this.#logger = options.logger ?? createLogger('info');
    this.#debounceMs = integerOption(options.debounceMs, 350, 25, 60_000);
    this.#maxWaitMs = integerOption(options.maxWaitMs, 2_000, this.#debounceMs, 120_000);
    this.#awaitWriteFinishMs = integerOption(options.awaitWriteFinishMs, 250, 50, 30_000);
    this.#pollingIntervalMs = integerOption(options.pollingIntervalMs, 250, 50, 10_000);
  }

  public static async start(rootInput: string, options: CodebaseWatcherOptions): Promise<CodebaseWatcher> {
    const root = await canonicalDirectory(rootInput);
    const instance = new CodebaseWatcher(root, options);
    instance.#start();
    return instance;
  }

  public get root(): string {
    return this.#root;
  }

  public health(): WatcherHealth {
    const watchedDirectoryCount = this.#watcher === null
      ? 0
      : Object.keys(this.#watcher.getWatched()).length;
    return {
      root: this.#root,
      lifecycle: this.#lifecycle,
      ready: this.#ready,
      pendingEvents: this.#pending.size + this.#reconcileReasons.size,
      deliveredBatches: this.#deliveredBatches,
      lastEventAt: this.#lastEventAt,
      lastFlushAt: this.#lastFlushAt,
      lastError: this.#lastError,
      errorCount: this.#errorCount,
      watchedDirectoryCount
    };
  }

  public requestReconcile(reason = 'manual-reconcile'): void {
    if (this.#closed) return;
    this.#reconcileReasons.add(sanitizeLogText(reason, 200));
    this.#lastEventAt = new Date().toISOString();
    this.#scheduleFlush();
  }

  public async flush(): Promise<void> {
    this.#clearTimers();
    this.#enqueueFlush();
    await this.#flushChain;
  }

  public async close(options: { flush?: boolean } = {}): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearTimers();
    this.#abortController.abort(new Error('Watcher closed.'));
    if (options.flush !== false) {
      this.#enqueueFlush();
      await this.#flushChain;
    }
    try {
      if (this.#watcher !== null) await this.#watcher.close();
    } finally {
      this.#watcher = null;
      this.#ready = false;
      this.#lifecycle = 'stopped';
    }
  }

  #start(): void {
    const usePolling = this.#options.usePolling ?? false;
    this.#watcher = watch('.', {
      cwd: this.#root,
      persistent: true,
      ignoreInitial: true,
      followSymlinks: false,
      alwaysStat: true,
      atomic: Math.max(100, this.#debounceMs),
      awaitWriteFinish: {
        stabilityThreshold: this.#awaitWriteFinishMs,
        pollInterval: Math.min(100, this.#awaitWriteFinishMs)
      },
      usePolling,
      interval: this.#pollingIntervalMs,
      binaryInterval: Math.max(this.#pollingIntervalMs, 500),
      ignorePermissionErrors: true,
      ignored: (path, stats) => this.#ignored(path, stats)
    });
    this.#watcher.on('add', path => this.#record('add', path));
    this.#watcher.on('change', path => this.#record('change', path));
    this.#watcher.on('unlink', path => this.#record('unlink', path));
    this.#watcher.on('addDir', path => this.#recordDirectory('directory-added', path));
    this.#watcher.on('unlinkDir', path => this.#recordDirectory('directory-deleted', path));
    this.#watcher.on('ready', () => {
      if (this.#closed) return;
      this.#ready = true;
      this.#lifecycle = this.#errorCount === 0 ? 'healthy' : 'degraded';
    });
    this.#watcher.on('error', error => {
      this.#handleError(error instanceof Error ? error : new Error(String(error)));
    });
  }

  #ignored(path: string, stats: Stats | undefined): boolean {
    const normalized = normalizedRelative(this.#root, path);
    if (normalized === null) return true;
    const directory = stats?.isDirectory();
    if (defaultIgnored(normalized, directory)) return true;
    try {
      return this.#options.shouldIgnore?.(normalized, directory) ?? false;
    } catch (error) {
      this.#handleError(error instanceof Error ? error : new Error(String(error)));
      return true;
    }
  }

  #record(kind: RawKind, path: string): void {
    if (this.#closed) return;
    const relativePath = normalizedRelative(this.#root, path);
    if (relativePath === null || relativePath.length === 0) return;
    const key = relativePathKey(relativePath);
    const observedAt = new Date().toISOString();
    const previous = this.#pending.get(key);
    if (previous === undefined) {
      this.#pending.set(key, { kind, relativePath, pathKey: key, observedAt });
    } else {
      const nextKind = coalesceKind(previous.kind, kind);
      if (nextKind === null) this.#pending.delete(key);
      else this.#pending.set(key, { kind: nextKind, relativePath, pathKey: key, observedAt });
    }
    if (isIgnoreControlFile(relativePath)) this.#reconcileReasons.add('ignore-rules-changed');
    this.#lastEventAt = observedAt;
    this.#scheduleFlush();
  }

  #recordDirectory(reason: string, path: string): void {
    if (this.#closed) return;
    const relativePath = normalizedRelative(this.#root, path);
    if (relativePath === null || relativePath.length === 0) return;
    this.#reconcileReasons.add(reason);
    this.#lastEventAt = new Date().toISOString();
    this.#scheduleFlush();
  }

  #scheduleFlush(): void {
    if (this.#debounceTimer !== null) clearTimeout(this.#debounceTimer);
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = null;
      this.#enqueueFlush();
    }, this.#debounceMs);
    this.#debounceTimer.unref();
    if (this.#maxWaitTimer === null) {
      this.#maxWaitTimer = setTimeout(() => {
        this.#maxWaitTimer = null;
        if (this.#debounceTimer !== null) {
          clearTimeout(this.#debounceTimer);
          this.#debounceTimer = null;
        }
        this.#enqueueFlush();
      }, this.#maxWaitMs);
      this.#maxWaitTimer.unref();
    }
  }

  #clearTimers(): void {
    if (this.#debounceTimer !== null) clearTimeout(this.#debounceTimer);
    if (this.#maxWaitTimer !== null) clearTimeout(this.#maxWaitTimer);
    this.#debounceTimer = null;
    this.#maxWaitTimer = null;
  }

  #enqueueFlush(): void {
    this.#clearTimers();
    const pending = [...this.#pending.values()];
    const reasons = [...this.#reconcileReasons];
    this.#pending.clear();
    this.#reconcileReasons.clear();
    if (pending.length === 0 && reasons.length === 0) return;
    this.#flushChain = this.#flushChain
      .then(() => this.#deliver(pending, reasons))
      .catch(error => {
        this.#handleError(error instanceof Error ? error : new Error(String(error)));
        if (!this.#closed) this.#reconcileReasons.add('previous-batch-failed');
      });
  }

  async #deliver(pending: PendingEvent[], reasons: string[]): Promise<void> {
    const verified = await Promise.all(pending.map(event => this.#verifyEvent(event)));
    const changes = await this.#coalesceRenames(verified.filter((change): change is WatchChange => change !== null));
    if (changes.length === 0 && reasons.length === 0) return;
    changes.sort(changeSort);
    const batch: WatchBatch = {
      root: this.#root,
      sequence: ++this.#sequence,
      changes,
      requiresFullReconcile: reasons.length > 0 || changes.some(change => !change.verified),
      reasons: [...new Set([
        ...reasons,
        ...(changes.some(change => !change.verified) ? ['unverified-change'] : [])
      ])].sort(),
      observedAt: new Date().toISOString()
    };
    await this.#options.onBatch(batch);
    this.#deliveredBatches += 1;
    this.#lastFlushAt = new Date().toISOString();
  }

  async #verifyEvent(event: PendingEvent): Promise<WatchChange | null> {
    const base = {
      relativePath: event.relativePath,
      pathKey: event.pathKey,
      observedAt: event.observedAt
    };
    if (event.kind === 'unlink') {
      try {
        const previousFingerprint = await this.#options.knownFingerprint?.(event.relativePath);
        return {
          ...base,
          kind: 'deleted',
          ...(validFingerprint(previousFingerprint) ? { previousFingerprint } : {}),
          verified: validFingerprint(previousFingerprint)
        };
      } catch (error) {
        this.#handleError(error instanceof Error ? error : new Error(String(error)));
        return { ...base, kind: 'deleted', verified: false };
      }
    }
    if (this.#options.verifyPath === undefined) {
      return { ...base, kind: event.kind === 'add' ? 'added' : 'modified', verified: false };
    }
    try {
      const fingerprint = await this.#options.verifyPath({
        root: this.#root,
        absolutePath: resolve(this.#root, event.relativePath),
        relativePath: event.relativePath,
        kind: event.kind === 'add' ? 'added' : 'modified',
        signal: this.#abortController.signal
      });
      if (fingerprint === null) {
        const previousFingerprint = await this.#options.knownFingerprint?.(event.relativePath);
        return {
          ...base,
          kind: 'deleted',
          ...(validFingerprint(previousFingerprint) ? { previousFingerprint } : {}),
          verified: true
        };
      }
      if (!validFingerprint(fingerprint)) throw new Error('Watcher verifier returned an invalid fingerprint.');
      const previousFingerprint = await this.#options.knownFingerprint?.(event.relativePath);
      const kind = validFingerprint(previousFingerprint) ? 'modified' : 'added';
      if (validFingerprint(previousFingerprint) && previousFingerprint.hash === fingerprint.hash) return null;
      return {
        ...base,
        kind,
        fingerprint,
        ...(validFingerprint(previousFingerprint) ? { previousFingerprint } : {}),
        verified: true
      };
    } catch (error) {
      this.#handleError(error instanceof Error ? error : new Error(String(error)));
      return { ...base, kind: event.kind === 'add' ? 'added' : 'modified', verified: false };
    }
  }

  async #coalesceRenames(input: WatchChange[]): Promise<WatchChange[]> {
    const deleted = input.filter(change => change.kind === 'deleted' && change.previousFingerprint !== undefined);
    const added = input.filter(change => change.kind === 'added' && change.fingerprint !== undefined);
    const consumed = new Set<WatchChange>();
    const renamed: WatchChange[] = [];
    for (const addition of added.sort(changeSort)) {
      const source = deleted
        .filter(candidate => !consumed.has(candidate))
        .sort(changeSort)
        .find(candidate => candidate.previousFingerprint?.hash === addition.fingerprint?.hash);
      if (source === undefined) continue;
      consumed.add(source);
      consumed.add(addition);
      renamed.push({
        kind: 'renamed',
        relativePath: addition.relativePath,
        pathKey: addition.pathKey,
        previousRelativePath: source.relativePath,
        previousPathKey: source.pathKey,
        ...(addition.fingerprint === undefined ? {} : { fingerprint: addition.fingerprint }),
        ...(source.previousFingerprint === undefined ? {} : { previousFingerprint: source.previousFingerprint }),
        verified: true,
        observedAt: addition.observedAt > source.observedAt ? addition.observedAt : source.observedAt
      });
    }
    return [...input.filter(change => !consumed.has(change)), ...renamed];
  }

  #handleError(error: Error): void {
    if (this.#closed && this.#lifecycle === 'stopped') return;
    this.#errorCount += 1;
    this.#lastError = sanitizeLogText(error.message);
    this.#lifecycle = this.#closed ? 'stopped' : 'degraded';
    this.#logger.warn('Codebase watcher degraded.', { error: this.#lastError, root: this.#root });
    try {
      this.#options.onError?.(error);
    } catch (callbackError) {
      this.#logger.warn('Codebase watcher error callback failed.', {
        error: callbackError instanceof Error ? callbackError.message : String(callbackError)
      });
    }
  }
}
