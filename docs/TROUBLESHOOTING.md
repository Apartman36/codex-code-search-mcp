# Troubleshooting

Start with non-sensitive diagnostics:

```powershell
node --version
npm --version
npm run typecheck
npm run verify:installation
npm run status
```

Do not paste `.env`, authorization headers, source chunks, vectors, full index
manifests, or private Git diffs into an issue or chat.

## Installation and build

### Node or npm is rejected

Use 64-bit Node.js 22.12 or newer and npm 10 or newer. The tested development
baseline is Node `v22.23.2` with npm `12.0.2`.

### `npm ci` reports a lockfile or peer-dependency error

Use the committed `package-lock.json` unchanged. Do not add
`--legacy-peer-deps`, `--force`, or disable lifecycle-script policy. If
`package.json` was intentionally changed, update the lockfile in a reviewed
dependency change and repeat the Windows and Ubuntu checks.

### LanceDB or ONNX native module does not load

Confirm the process is 64-bit Node on a supported Windows or Ubuntu runner,
then reinstall exactly from the lockfile:

```powershell
Remove-Item -Recurse -Force -LiteralPath .\node_modules
npm ci
```

The command above deletes only this repository's dependency directory. Check
endpoint-security quarantine if the error names a `.node` or DLL file. No
Docker, Python, WSL, database server, GPU, or compiler is required for the
prebuilt release dependencies.

## MCP connection

### Codex does not list `codebase_search`

Build first, then validate project-scoped configuration from the repository
root:

```powershell
npm run build
codex --strict-config -C "C:\path\to\codex-code-search-mcp" mcp list
codex -C "C:\path\to\codex-code-search-mcp" mcp get codebase_search
```

Confirm `.codex/config.toml` points to the absolute project directory and
`dist/server.js`. Restart or reconnect Codex after rebuilding. Do not add a
credential to the TOML file.

### Server starts and immediately exits

Run `npm run build` and inspect stderr. Common causes are a missing compiled
entry point, invalid environment value, `OPENROUTER_ALLOW_PAID_FALLBACK=true`,
an inaccessible data directory, or a corrupt active manifest.

### Protocol parse errors or unexpected stdout

In server mode, every stdout byte must be MCP JSON-RPC. Application diagnostics
belong on stderr. Do not wrap the server in a script that prints banners to
stdout. Use the MCP Inspector for an isolated check:

```powershell
npx @modelcontextprotocol/inspector node .\dist\server.js
```

The Inspector is an optional development download, not a runtime dependency.

## Indexing

### A file is missing from results

Check `.gitignore`, nested ignore rules, `.code-search-ignore`, the persisted
include/exclude scan policy, default secret/generated-file exclusions, custom
data/model roots, file size, binary detection, and minified-file detection. The
default maximum is 1 MiB. Then run an explicit update. Do not weaken secret
exclusions merely to improve recall.

### An update failed

The prior active generation should remain searchable. Inspect `index_status`
or `npm run status`; correct the reported parser/provider/disk/lock error and
retry. Do not manually rename staging directories or point `current.json` at
the newest directory.

### Index is stale after editing

Watcher events are debounced hints, not the source of truth. Run:

```powershell
npm run update -- --codebase <name>
```

An ignore-file change, event overflow, rename ambiguity, or watcher error can
require a full hash reconciliation.

### Storage is reported corrupt

Stop all server/indexer processes. Preserve redacted diagnostics and, if
needed, copy the application-data directory for private forensic inspection.
Do not edit manifests or LanceDB files. If no valid prior generation can be
opened, clear only the exact affected codebase/fingerprint through the
validated destructive command or MCP tool, then rebuild from source.

### Writer lock appears stuck

Ensure no Codex/server/index process is active for that codebase. Do not delete
the entire data directory or break a lock solely because its timestamp is old;
PID reuse, clock changes, antivirus, and network filesystems can make that
unsafe. Prefer a local user-owned data directory and retry after terminating
the confirmed owner.

## Search quality and fallback

### Search reports degraded mode

Degraded mode means a compatible vector or reranker path was unavailable.
Lexical BM25 and exact-symbol results remain useful, but semantic completeness
is not implied. Verify source directly and either prepare the local fallback or
repair the exact provider fingerprint used by the index.

### Exact identifiers rank poorly

Use `search_symbol`, preserving identifier case. `search_code` is optimized for
behavioral/concept queries and fuses BM25 with compatible vectors; it is not a
replacement for exact-symbol lookup.

### Russian queries have weak lexical results

BM25 relies on token overlap. A prepared local MiniLM index may provide
cross-language semantic leads, but quality varies by domain. The committed
retrieval fixture contains Russian evaluation queries; consult executed
benchmark results rather than assuming parity with English.

### A model change made the vector index unavailable

This is expected. The model, revision, dimension, dtype, normalization,
query/document prefixes, and chunker version form the embedding fingerprint.
Build a separate compatible index or reindex; never relabel the old table.

## OpenRouter

### Credentials are configured but remote use is denied

A key is authentication, not consent. `CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION`
defaults to `deny`, and a remote-capable operation can require its own consent.
Enable remote transmission only for explicitly authorized non-sensitive source.

### HTTP 401 or 403

The credential or account is not authorized for the route. The development
synthetic smoke returned HTTP 403, so successful live access is not claimed.
Verify account/provider policy outside logs; never print the key. Local or
lexical fallback remains the safe recovery.

### HTTP 402, 404, 429, or provider outage

The exact free model may be ineligible, missing, rate-limited, or unavailable.
The client does not remove `:free`, choose another provider, or enable paid
fallback. Respect `Retry-After`, wait for quota/provider recovery, retry the
operation manually, or use local/BM25 mode. This release has no cross-request
circuit breaker.

### Reranking does not run in `auto`

That is intentional. The free reranker has not been live-tested on the project
and no executed code-search evaluation has justified automatic use. Explicit
`on` also requires remote-source consent and falls back to RRF on error.

## Local model

See [troubleshooting/LOCAL_MODEL.md](troubleshooting/LOCAL_MODEL.md) for cache,
integrity, offline verification, ONNX errors, performance, and redownload steps.

## Git history

History search is available only when history was explicitly included in the
index. Missing Git, a shallow repository, rewritten ancestry, oversized diffs,
or redaction limits can reduce results. Rewritten history requires a bounded
rebuild; it must not be merged into the prior cursor by guesswork.

Author email and probable credentials are redacted before persistence. Remote
history embedding is a separate privacy decision and defaults off.
