export type WatcherLifecycle = 'starting' | 'healthy' | 'degraded' | 'stopped';
export type WatchChangeKind = 'added' | 'modified' | 'deleted' | 'renamed';

export interface WatchPathFingerprint {
  hash: string;
  size: number;
  modifiedAtMs: number;
}

export interface WatchVerificationRequest {
  root: string;
  absolutePath: string;
  relativePath: string;
  kind: 'added' | 'modified';
  signal: AbortSignal;
}

export type WatchPathVerifier = (
  request: WatchVerificationRequest
) => Promise<WatchPathFingerprint | null>;

export type KnownPathFingerprint = (
  relativePath: string
) => WatchPathFingerprint | null | undefined | Promise<WatchPathFingerprint | null | undefined>;

export interface WatchChange {
  kind: WatchChangeKind;
  relativePath: string;
  pathKey: string;
  previousRelativePath?: string;
  previousPathKey?: string;
  fingerprint?: WatchPathFingerprint;
  previousFingerprint?: WatchPathFingerprint;
  verified: boolean;
  observedAt: string;
}

export interface WatchBatch {
  root: string;
  sequence: number;
  changes: WatchChange[];
  requiresFullReconcile: boolean;
  reasons: string[];
  observedAt: string;
}

export interface WatcherHealth {
  root: string;
  lifecycle: WatcherLifecycle;
  ready: boolean;
  pendingEvents: number;
  deliveredBatches: number;
  lastEventAt: string;
  lastFlushAt: string;
  lastError: string;
  errorCount: number;
  watchedDirectoryCount: number;
}
