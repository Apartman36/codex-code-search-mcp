import { stat } from 'node:fs/promises';
import { MiniLmEmbeddingProvider } from '../embeddings/minilm-embedding-provider.js';
import { OpenRouterEmbeddingProvider } from '../embeddings/openrouter-embedding-provider.js';
import type { ApplicationServices } from './application.js';
import type { IndexOperationResult } from '../indexing/indexer.js';
import { resolveExistingInsideRoot } from '../security/paths.js';
import type { IndexManifest } from '../types.js';

async function estimateKnownStaleFiles(
  root: string,
  manifest: IndexManifest,
  signal: AbortSignal | undefined
): Promise<number> {
  let stale = 0;
  const files = Object.values(manifest.files);
  for (let offset = 0; offset < files.length; offset += 64) {
    signal?.throwIfAborted();
    const checks = await Promise.all(
      files.slice(offset, offset + 64).map(async file => {
        try {
          const path = await resolveExistingInsideRoot(root, file.relativePath);
          const information = await stat(path);
          return (
            information.size !== file.size
            || Math.abs(information.mtimeMs - file.modifiedAtMs) > 1
          ) ? 1 : 0;
        } catch {
          return 1;
        }
      })
    );
    stale += checks.reduce<number>((sum, value) => sum + value, 0);
  }
  return stale;
}

export function summarizeIndexOperation(operation: IndexOperationResult): Record<string, unknown> {
  const manifest = operation.manifest;
  return {
    codebase: manifest.codebase,
    generation: manifest.generation,
    schemaVersion: manifest.schemaVersion,
    fileCount: manifest.fileCount,
    chunkCount: manifest.chunkCount,
    lastIndexedAt: manifest.lastIndexedAt,
    scanPolicy: manifest.scanPolicy ?? { include: [], exclude: [] },
    vectorIndexes: Object.values(manifest.vectors).map(vector => ({
      fingerprintId: vector.fingerprintId,
      provider: vector.fingerprint.provider,
      model: vector.fingerprint.model,
      revision: vector.fingerprint.revision,
      dimension: vector.fingerprint.dimension,
      chunkCount: vector.chunkCount,
      builtAt: vector.builtAt
    })),
    gitHistory: {
      enabled: manifest.git.enabled,
      commitCount: manifest.git.commitCount,
      lastCommit: manifest.git.lastCommit
    },
    warnings: operation.warnings,
    degraded: operation.degraded,
    scan: operation.scan,
    providers: operation.providers,
    timingsMs: operation.timingsMs
  };
}

export async function listIndexedCodebases(app: ApplicationServices): Promise<Record<string, unknown>> {
  const snapshot = await app.search.listCodebases();
  const entries = await Promise.all(
    Object.values(snapshot.registry.codebases).map(async entry => {
      const manifest = await app.store.getActiveManifest(entry.codebase.id);
      if (manifest === null) {
        return {
          id: entry.codebase.id,
          name: entry.codebase.name,
          root: entry.codebase.root,
          active: false
        };
      }
      const ageMs = Math.max(0, Date.now() - Date.parse(manifest.lastIndexedAt));
      const vectorIndexes = Object.values(manifest.vectors).map(vector => ({
        fingerprintId: vector.fingerprintId,
        provider: vector.fingerprint.provider,
        model: vector.fingerprint.model,
        revision: vector.fingerprint.revision,
        dimension: vector.fingerprint.dimension,
        chunkCount: vector.chunkCount,
        builtAt: vector.builtAt
      }));
      return {
        id: entry.codebase.id,
        name: entry.codebase.name,
        root: entry.codebase.root,
        active: true,
        fileCount: manifest.fileCount,
        chunkCount: manifest.chunkCount,
        lastIndexedAt: manifest.lastIndexedAt,
        indexAgeMs: ageMs,
        freshness: ageMs < 300_000 ? 'recent' : ageMs < 86_400_000 ? 'aged' : 'old',
        lexicalIndex: true,
        gitHistoryIndex: manifest.git.enabled,
        localFallbackAvailable: vectorIndexes.some(vector => vector.provider === 'local'),
        vectorIndexes
      };
    })
  );
  entries.sort((left, right) => String(left.name).localeCompare(String(right.name), 'en'));
  return { codebases: entries, recoveredRegistryEntries: snapshot.recoveredEntries };
}

export async function indexStatus(
  app: ApplicationServices,
  options: {
    codebase?: string;
    checkProviders?: boolean;
    allowRemoteTransmission?: boolean;
    signal?: AbortSignal;
  } = {}
): Promise<Record<string, unknown>> {
  const targets = await app.search.resolveCodebases(options.codebase);
  const statuses = await Promise.all(
    targets.map(async target => {
      const [status, knownStaleFiles] = await Promise.all([
        app.store.status(target.codebase.id),
        estimateKnownStaleFiles(target.codebase.root, target.manifest, options.signal)
      ]);
      const watcher = app.watchers.status(target.codebase.id);
      const staleFileEstimate = watcher.reconcilePending || (watcher.health?.pendingEvents ?? 0) > 0
        ? Math.max(1, knownStaleFiles)
        : knownStaleFiles;
      const progress = app.indexing.progress(target.codebase.id);
      return {
        codebase: target.codebase,
        progress,
        storage: {
          codebaseId: status.codebaseId,
          activeGeneration: status.activeGeneration,
          lexicalRows: status.lexicalRows,
          lexicalIndexReady: status.lexicalIndexReady,
          vectorTables: status.vectorTables,
          gitRows: status.gitRows,
          staleGenerations: status.staleGenerations,
          stagingGenerations: status.stagingGenerations,
          manifest: status.manifest === null ? null : {
            generation: status.manifest.generation,
            fileCount: status.manifest.fileCount,
            chunkCount: status.manifest.chunkCount,
            lastIndexedAt: status.manifest.lastIndexedAt,
            chunkerFingerprint: status.manifest.chunkerFingerprint,
            vectorFingerprints: Object.keys(status.manifest.vectors),
            git: status.manifest.git
          }
        },
        lastSuccessfulIndex: target.manifest.lastIndexedAt,
        lastFailure: progress.find(value => value.lastFailure !== '')?.lastFailure ?? status.lastFailure,
        staleFileEstimate,
        watcher,
        localFallbackAvailable: Object.values(target.manifest.vectors).some(
          vector => vector.fingerprint.provider === 'local'
        )
      };
    })
  );

  let providers: unknown = {
    checked: false,
    diagnostic: 'Provider health checks were not requested.',
    fingerprints: await providerFingerprints(app)
  };
  if (options.checkProviders === true) {
    const local = new MiniLmEmbeddingProvider(app.config);
    const perOperationConsent = options.allowRemoteTransmission === true;
    const globalPolicyAllows = app.config.openRouter.sourceTransmissionDefault === 'allow';
    const remoteAllowed = perOperationConsent && globalPolicyAllows;
    const remote = new OpenRouterEmbeddingProvider(app.config.openRouter, {
      allowSourceTransmission: remoteAllowed
    });
    const [localHealth, remoteHealth] = await Promise.all([
      local.healthCheck(options.signal === undefined ? {} : { signal: options.signal }),
      remote.healthCheck(options.signal === undefined ? {} : { signal: options.signal })
    ]);
    providers = {
      checked: true,
      globalRemoteSourceTransmissionPolicy: app.config.openRouter.sourceTransmissionDefault,
      perOperationRemoteSourceTransmissionConsent: perOperationConsent,
      remoteTransmissionAllowed: remoteAllowed,
      local: localHealth,
      openrouter: remoteHealth,
      fingerprints: await providerFingerprints(app)
    };
  }
  return { codebases: statuses, providers };
}

async function providerFingerprints(app: ApplicationServices): Promise<Record<string, unknown>> {
  const local = new MiniLmEmbeddingProvider(app.config);
  const openrouter = new OpenRouterEmbeddingProvider(app.config.openRouter, { allowSourceTransmission: false });
  const [localFingerprint, openRouterFingerprint] = await Promise.all([
    local.fingerprint(),
    openrouter.fingerprint()
  ]);
  return { local: localFingerprint, openrouter: openRouterFingerprint };
}

export async function exactCodebaseByName(app: ApplicationServices, name: string) {
  const snapshot = await app.search.listCodebases();
  const matches = Object.values(snapshot.registry.codebases).filter(entry => entry.codebase.name === name);
  if (matches.length === 0) throw new Error(`Indexed codebase with exact name '${name}' was not found.`);
  if (matches.length > 1) throw new Error(`Indexed codebase name '${name}' is ambiguous; destructive deletion is refused.`);
  const match = matches[0];
  if (match === undefined) throw new Error('Exact codebase resolution failed.');
  return match.codebase;
}
