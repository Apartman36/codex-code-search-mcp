# ADR-0008: Incremental Indexing

## Status

Accepted on 2026-08-18.

## Context

Windows watcher events can duplicate, reorder, or omit changes. Failed updates must preserve the prior searchable index, and unchanged files must not be re-embedded.

## Options considered

- Mutate active tables in place
- Trust watcher events directly
- Hash-verified generation rebuild with reuse of unchanged rows/vectors
- Rebuild every file after every event

## Decision

Serialize writers with a process lock. Scan deterministically, compare normalized paths plus content hashes, and classify additions, modifications, deletions, and hash-confirmed renames. Re-chunk and re-embed only affected files. Reuse unchanged chunk rows and vectors while writing a staging generation, validate counts/fingerprints/FTS, then atomically replace the active manifest pointer.

Persist the effective include/exclude scan policy in the manifest. Use Chokidar
in the long-running MCP process with debounce and event coalescing, but treat
events only as hints for an authoritative rescan/hash reconciliation. Ignore-rule
changes trigger full reconciliation. Automatic watcher updates are disabled for
generations containing remote vectors because a background event cannot grant
source-transmission consent.

## Rationale

Generation activation provides simple crash recovery across multiple LanceDB tables. Hashes correct unreliable watcher semantics while avoiding duplicate embeddings.

## Consequences

- Storage may be rewritten even though parsing/embedding computation is incremental.
- Failed staging generations are diagnostic artifacts and never become active.
- CLI one-shot commands do not keep watchers alive; remote-vector indexes require
  an explicit manual update.
- Manual `update_index` remains the authoritative fallback.

## Risks

- Very large repositories can require significant temporary disk and memory during generation assembly.
- Process crashes can leave advisory lock files. `proper-lockfile` uses a
  heartbeat/stale threshold and bounded retries; clock, filesystem, or PID reuse
  edge cases remain residual risk.

## Rejected alternatives

In-place multi-table mutation lacks an atomic commit boundary. Event-only updates are unreliable on Windows. Full re-embedding wastes CPU, quota, and time.
