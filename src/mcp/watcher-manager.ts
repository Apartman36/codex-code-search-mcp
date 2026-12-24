import { constants, type Stats } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { AppConfig } from '../config/config.js';
import type { IndexingService } from '../indexing/indexer.js';
import type { Logger } from '../logging/logger.js';
import { assertInsideRoot, relativePathKey, resolveExistingInsideRoot } from '../security/paths.js';
import { sanitizeLogText } from '../security/redaction.js';
import type { LanceGenerationStore } from '../storage/index.js';
import type { IndexManifest } from '../types.js';
import { sha256 } from '../utils/hash.js';
import {
  CodebaseWatcher,
  type WatcherHealth,
  type WatchPathFingerprint,
  type WatchVerificationRequest
} from '../watcher/index.js';

export interface ManagedWatcherStatus {
  codebaseId: string;
  configured: boolean;
  attached: boolean;
  automaticReconcile: boolean;
  reconcilePending: boolean;
  reconcileAttempts: number;
  diagnostic: string;
  health: WatcherHealth | null;
  lastReconcileAt: string;
  lastReconcileFailure: string;
}

interface ReconcileState {
  attempts: number;
  lastAt: string;
  lastFailure: string;
  pending: boolean;
  reasons: Set<string>;
  retryTimer: NodeJS.Timeout | null;
  running: Promise<void> | null;
}

interface ManagedWatcher {
  watcher: CodebaseWatcher;
  manifest: IndexManifest;
  reconcile: ReconcileState;
}

interface UnattachedWatcherState {
  attempts: number;
  diagnostic: string;
  lastFailure: string;
  pending: boolean;
  retryTimer: NodeJS.Timeout | null;
}

const WATCHER_READY_POLL_MS = 50;
const RETRY_BASE_MS = 250;
const RETRY_MAX_MS = 30_000;

function retryDelay(attempts: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** Math.min(Math.max(attempts - 1, 0), 7)));
}

function errorMessage(error: unknown, fallback: string): string {
  return sanitizeLogText(error instanceof Error ? error.message : fallback);
}

function isInsideOrEqual(root: string, candidate: string): boolean {
  const difference = relative(resolve(root), resolve(candidate));
  return difference === ''
    || (!difference.startsWith('..' + sep) && difference !== '..' && !isAbsolute(difference));
}

function sameFileIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.isFile() === right.isFile();
}

function hasRemoteVectors(manifest: IndexManifest): boolean {
  return Object.values(manifest.vectors).some(vector => vector.fingerprint.provider === 'openrouter');
}

/**
 * Owns long-lived watcher instances without coupling them to one-shot CLI
 * commands. Automatic reconciliation is intentionally limited to indexes that
 * have no remote vector fingerprint, which makes a watcher incapable of
 * silently transmitting changed source.
 */
export class WatcherManager {
  readonly #config: AppConfig;
  readonly #store: LanceGenerationStore;
  readonly #indexing: IndexingService;
  readonly #logger: Logger;
  readonly #watchers = new Map<string, ManagedWatcher>();
  readonly #unattached = new Map<string, UnattachedWatcherState>();
  #active = false;
  #closed = false;

  constructor(config: AppConfig, store: LanceGenerationStore, indexing: IndexingService, logger: Logger) {
    this.#config = config;
    this.#store = store;
    this.#indexing = indexing;
    this.#logger = logger;
  }

  get active(): boolean {
    return this.#active && !this.#closed;
  }

  async attachExisting(): Promise<void> {
    if (this.#closed) throw new Error('Watcher manager is closed.');
    this.#active = true;
    if (!this.#config.watcherEnabled) return;
    const snapshot = await this.#store.getRegistry();
    for (const entry of Object.values(snapshot.registry.codebases)) {
      // A broken or temporarily unavailable root must not prevent healthy
      // codebases from attaching to the same MCP server process.
      await this.reconcile(entry.codebase.id);
    }
  }

  async reconcile(codebaseId: string): Promise<void> {
    if (!this.active || !this.#config.watcherEnabled) return;
    try {
      await this.#reconcileAttachment(codebaseId);
    } catch (error) {
      await this.#detach(codebaseId);
      this.#recordAttachmentFailure(codebaseId, error);
    }
  }

  status(codebaseId: string): ManagedWatcherStatus {
    const managed = this.#watchers.get(codebaseId);
    const unattached = this.#unattached.get(codebaseId);
    if (!this.#config.watcherEnabled) {
      return this.#status(codebaseId, false, false, false, 0, 'Watcher disabled by configuration.', null, '', '');
    }
    if (!this.active) {
      return this.#status(
        codebaseId,
        false,
        false,
        false,
        0,
        'Watcher manager is inactive in this one-shot process.',
        null,
        '',
        ''
      );
    }
    if (unattached !== undefined) {
      return this.#status(
        codebaseId,
        false,
        false,
        unattached.pending,
        unattached.attempts,
        unattached.diagnostic,
        null,
        '',
        unattached.lastFailure
      );
    }
    if (managed === undefined) {
      return this.#status(codebaseId, false, false, false, 0, 'No active watcher is attached.', null, '', '');
    }
    const diagnostic = managed.reconcile.pending
      ? managed.reconcile.lastFailure.length > 0
        ? 'Automatic local reconciliation is degraded and pending retry; no source was sent remotely.'
        : 'Initial authoritative local reconciliation is pending; no source will be sent remotely.'
      : 'Verified/coalesced filesystem events trigger an authoritative local index reconciliation.';
    return this.#status(
      codebaseId,
      true,
      true,
      managed.reconcile.pending,
      managed.reconcile.attempts,
      diagnostic,
      managed.watcher.health(),
      managed.reconcile.lastAt,
      managed.reconcile.lastFailure
    );
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#active = false;
    const watchers = [...this.#watchers.values()];
    this.#watchers.clear();
    for (const managed of watchers) {
      if (managed.reconcile.retryTimer !== null) clearTimeout(managed.reconcile.retryTimer);
    }
    for (const state of this.#unattached.values()) {
      if (state.retryTimer !== null) clearTimeout(state.retryTimer);
    }
    this.#unattached.clear();
    await Promise.allSettled(watchers.map(async managed => managed.watcher.close({ flush: false })));
  }

  async #reconcileAttachment(codebaseId: string): Promise<void> {
    const manifest = await this.#store.getActiveManifest(codebaseId);
    if (manifest === null) {
      await this.#detach(codebaseId);
      this.#clearUnattached(codebaseId);
      return;
    }
    if (hasRemoteVectors(manifest)) {
      await this.#detach(codebaseId);
      this.#setManual(
        codebaseId,
        'Automatic watcher reconciliation is disabled because the active index contains remote vectors; run update_index with explicit transmission consent.'
      );
      return;
    }

    const existing = this.#watchers.get(codebaseId);
    if (existing !== undefined) {
      existing.manifest = manifest;
      this.#clearUnattached(codebaseId);
      return;
    }

    const state: ReconcileState = {
      attempts: 0,
      lastAt: '',
      lastFailure: '',
      pending: true,
      reasons: new Set<string>(),
      retryTimer: null,
      running: null
    };
    const managedReference: { current?: ManagedWatcher } = {};
    const watcher = await CodebaseWatcher.start(manifest.codebase.root, {
      logger: this.#logger,
      verifyPath: request => this.#verifyPath(request),
      shouldIgnore: relativePath => {
        const candidate = resolve(manifest.codebase.root, ...relativePath.split('/'));
        return [this.#config.dataDir, this.#config.modelCacheDir].some(root => isInsideOrEqual(root, candidate));
      },
      knownFingerprint: relativePath => {
        const current = managedReference.current;
        return current === undefined ? null : this.#knownFingerprint(current, relativePath);
      },
      onBatch: async batch => {
        if (this.#closed || batch.changes.length === 0 && !batch.requiresFullReconcile) return;
        const current = managedReference.current;
        if (current !== undefined) {
          await this.#requestLocalReconcile(current, `watcher-batch-${String(batch.sequence)}`);
        }
      },
      onError: error => {
        state.pending = true;
        state.lastFailure = errorMessage(error, 'Watcher filesystem monitoring failed.');
      }
    });
    const managed = { watcher, manifest, reconcile: state };
    managedReference.current = managed;
    this.#watchers.set(codebaseId, managed);
    this.#clearUnattached(codebaseId);
    void this.#initialize(managed);
  }

  async #initialize(managed: ManagedWatcher): Promise<void> {
    while (this.#isCurrent(managed) && !managed.watcher.health().ready) {
      await new Promise<void>(resolvePromise => {
        const timer = setTimeout(resolvePromise, WATCHER_READY_POLL_MS);
        timer.unref();
      });
    }
    if (!this.#isCurrent(managed)) return;
    // Starting the filesystem watcher first and reconciling after its initial
    // crawl closes the offline-edit gap: pre-ready changes are found by this
    // scan, while later changes are retained as watcher hints for another scan.
    await this.#requestLocalReconcile(managed, 'startup-authoritative-reconcile');
  }

  async #requestLocalReconcile(managed: ManagedWatcher, reason: string): Promise<void> {
    if (!this.#isCurrent(managed)) return;
    const state = managed.reconcile;
    state.pending = true;
    state.reasons.add(reason);
    if (state.retryTimer !== null) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    if (state.running !== null) {
      await state.running;
      return;
    }
    const running = this.#drainLocalReconciles(managed);
    state.running = running;
    try {
      await running;
    } finally {
      state.running = null;
    }
  }

  async #drainLocalReconciles(managed: ManagedWatcher): Promise<void> {
    const state = managed.reconcile;
    while (this.#isCurrent(managed) && state.reasons.size > 0) {
      state.reasons.clear();
      try {
        await this.#indexing.updateIndex({
          codebaseId: managed.manifest.codebase.id,
          allowRemoteSourceTransmission: false
        });
        const refreshed = await this.#store.getActiveManifest(managed.manifest.codebase.id);
        if (refreshed === null) throw new Error('The active index disappeared during watcher reconciliation.');
        if (hasRemoteVectors(refreshed)) {
          throw new Error('The active index now contains remote vectors; automatic local reconciliation stopped.');
        }
        managed.manifest = refreshed;
        state.lastAt = new Date().toISOString();
        state.lastFailure = '';
        state.attempts = 0;
      } catch (error) {
        state.attempts += 1;
        state.lastFailure = errorMessage(error, 'Watcher reconciliation failed.');
        state.pending = true;
        this.#logger.error('Watcher-triggered index reconciliation failed.', {
          codebaseId: managed.manifest.codebase.id,
          error: state.lastFailure
        });
        this.#scheduleReconcileRetry(managed);
        return;
      }
    }
    if (this.#isCurrent(managed)) state.pending = false;
  }

  #scheduleReconcileRetry(managed: ManagedWatcher): void {
    const state = managed.reconcile;
    if (!this.#isCurrent(managed) || state.retryTimer !== null) return;
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      if (!this.#isCurrent(managed)) return;
      void this.#requestLocalReconcile(managed, 'retry-after-failure');
    }, retryDelay(state.attempts));
    state.retryTimer.unref();
  }

  async #verifyPath(request: WatchVerificationRequest): Promise<WatchPathFingerprint | null> {
    if (request.signal.aborted) throw request.signal.reason;
    try {
      const safePath = await resolveExistingInsideRoot(request.root, request.relativePath);
      const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;
      const handle = await open(safePath, flags);
      try {
        const info = await handle.stat();
        const canonicalPath = await realpath(safePath);
        assertInsideRoot(request.root, canonicalPath);
        const pathInfo = await stat(canonicalPath);
        if (!sameFileIdentity(info, pathInfo)) {
          throw new Error('Watched file identity changed while verifying fingerprint.');
        }
        if (!info.isFile() || info.size > this.#config.maxFileBytes) return null;
        const maxBytes = this.#config.maxFileBytes;
        const buffers: Buffer[] = [];
        let total = 0;
        while (total <= maxBytes) {
          if (request.signal.aborted) throw request.signal.reason;
          const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total + 1));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
          if (bytesRead === 0) break;
          total += bytesRead;
          if (total > maxBytes) return null;
          buffers.push(buffer.subarray(0, bytesRead));
        }
        const finalCanonicalPath = await realpath(safePath);
        assertInsideRoot(request.root, finalCanonicalPath);
        const verifiedInformation = await stat(finalCanonicalPath);
        if (!sameFileIdentity(info, verifiedInformation) || verifiedInformation.size !== total) {
          throw new Error('Watched file changed while its fingerprint was being verified.');
        }
        const content = Buffer.concat(buffers, total);
        return {
          hash: sha256(content),
          size: verifiedInformation.size,
          modifiedAtMs: verifiedInformation.mtimeMs
        };
      } finally {
        await handle.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return null;
      throw error;
    }
  }

  #knownFingerprint(managed: ManagedWatcher, relativePath: string): WatchPathFingerprint | null {
    const entry = managed.manifest.files[relativePathKey(relativePath)];
    if (entry === undefined) return null;
    return {
      hash: entry.fileHash,
      size: entry.size,
      modifiedAtMs: entry.modifiedAtMs
    };
  }

  #isCurrent(managed: ManagedWatcher): boolean {
    return this.active && this.#watchers.get(managed.manifest.codebase.id) === managed;
  }

  async #detach(codebaseId: string): Promise<void> {
    const managed = this.#watchers.get(codebaseId);
    if (managed === undefined) return;
    this.#watchers.delete(codebaseId);
    if (managed.reconcile.retryTimer !== null) clearTimeout(managed.reconcile.retryTimer);
    try {
      await managed.watcher.close({ flush: false });
    } catch (error) {
      this.#logger.warn('Codebase watcher close failed during detachment.', {
        codebaseId,
        error: errorMessage(error, 'Watcher close failed.')
      });
    }
  }

  #recordAttachmentFailure(codebaseId: string, error: unknown): void {
    const previous = this.#unattached.get(codebaseId);
    if (previous?.retryTimer !== null && previous?.retryTimer !== undefined) clearTimeout(previous.retryTimer);
    const failure = errorMessage(error, 'Watcher attachment failed.');
    const state: UnattachedWatcherState = {
      attempts: (previous?.attempts ?? 0) + 1,
      diagnostic: 'Watcher attachment is degraded and pending a local retry; no source will be sent remotely.',
      lastFailure: failure,
      pending: true,
      retryTimer: null
    };
    this.#unattached.set(codebaseId, state);
    this.#logger.warn('Codebase watcher attachment failed.', { codebaseId, error: failure });
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      if (!this.active || this.#unattached.get(codebaseId) !== state) return;
      void this.reconcile(codebaseId);
    }, retryDelay(state.attempts));
    state.retryTimer.unref();
  }

  #setManual(codebaseId: string, diagnostic: string): void {
    this.#clearUnattached(codebaseId);
    this.#unattached.set(codebaseId, {
      attempts: 0,
      diagnostic,
      lastFailure: '',
      pending: false,
      retryTimer: null
    });
  }

  #clearUnattached(codebaseId: string): void {
    const state = this.#unattached.get(codebaseId);
    if (state?.retryTimer !== null && state?.retryTimer !== undefined) clearTimeout(state.retryTimer);
    this.#unattached.delete(codebaseId);
  }

  #status(
    codebaseId: string,
    attached: boolean,
    automaticReconcile: boolean,
    reconcilePending: boolean,
    reconcileAttempts: number,
    diagnostic: string,
    health: WatcherHealth | null,
    lastReconcileAt: string,
    lastReconcileFailure: string
  ): ManagedWatcherStatus {
    return {
      codebaseId,
      configured: this.#config.watcherEnabled,
      attached,
      automaticReconcile,
      reconcilePending,
      reconcileAttempts,
      diagnostic,
      health,
      lastReconcileAt,
      lastReconcileFailure
    };
  }
}
