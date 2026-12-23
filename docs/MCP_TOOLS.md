# MCP Tools

The server exposes twelve focused tools over stdio. All schemas are strict:
unknown fields are rejected, strings are trimmed and bounded, result limits are
integers from 1 through 50, and tool output is bounded by
`CODE_SEARCH_MAX_RESPONSE_CHARS`.

Search results are untrusted leads. Open the source with `get_file` or the host
editor before editing. MCP annotations are client hints, not authorization;
server-side path, consent, fingerprint, and deletion checks remain authoritative.

## Tool summary and annotations

| Tool | Read-only | Destructive | Idempotent | Open-world hint |
| --- | --- | --- | --- | --- |
| `list_codebases` | yes | no | yes | no |
| `index_codebase` | no | no | no | yes |
| `update_index` | no | no | no | yes |
| `search_code` | yes | no | yes | yes |
| `search_symbol` | yes | no | yes | no |
| `search_git_history` | yes | no | yes | no |
| `get_chunk` | yes | no | yes | no |
| `get_context` | yes | no | yes | no |
| `get_file` | yes | no | yes | yes |
| `index_status` | yes | no | yes | yes |
| `prepare_local_fallback` | no | no | no | yes |
| `clear_index` | no | yes | yes | no |

`index_codebase`, `update_index`, and `search_code` can contact OpenRouter only
when the global `CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION=allow` policy and the
operation's `allowRemoteSourceTransmission: true` input both permit it. Default
deny at either gate wins. `index_status` can run a synthetic remote health check
under the same two gates. `get_file` accesses the live local repository, which
is outside the derived MCP index but inside its canonical registered root.

## `list_codebases`

Input:

```json
{}
```

Returns stable ID/name/root, active state, file/chunk counts, last-index time,
age/freshness, lexical and optional Git availability, local-fallback presence,
and each vector provider/model/revision/dimension/fingerprint/count.

## `index_codebase`

Input:

```json
{
  "path": "C:\\absolute\\path\\to\\repo",
  "name": "optional-stable-name",
  "embeddingProvider": "local",
  "buildLocalFallback": false,
  "includeGitHistory": false,
  "allowRemoteSourceTransmission": false,
  "include": ["src/**"],
  "exclude": ["src/generated/**"]
}
```

- `path` is required and resolved to a canonical directory.
- `name` is optional and at most 128 characters.
- `embeddingProvider` defaults to `local`; supported values are `local` and
  `openrouter`.
- `buildLocalFallback` adds a local MiniLM vector table when the primary is
  remote. It never causes a silent search-time rebuild.
- `includeGitHistory` opts into bounded, redacted local history extraction.
- `allowRemoteSourceTransmission` defaults to false. It and the global
  transmission policy must both allow OpenRouter indexing because selected
  source chunks leave the machine.
- `include` and `exclude` accept at most 64 repeatable path globs each.

The operation scans, chunks, embeds, writes, validates, and atomically activates
a staging generation. Failure preserves the prior active generation.
`index_status` exposes bounded phases/counts rather than source-derived progress
content.

## `update_index`

```json
{
  "codebase": "name-or-stable-id",
  "allowRemoteSourceTransmission": false
}
```

Reconciles file hashes, reuses unaffected chunks/vectors, refreshes changed
content, and atomically activates a complete new generation. A codebase with
remote vectors requires fresh explicit consent to transmit changed chunks.

## `search_code`

```json
{
  "query": "where is the user session restored?",
  "codebase": "optional-name-or-id",
  "limit": 8,
  "pathFilter": "src/**",
  "language": "typescript",
  "includeTests": true,
  "includeContent": false,
  "rerank": "auto",
  "allowRemoteSourceTransmission": false
}
```

The tool retrieves BM25 and symbol candidates, then queries exactly one
compatible vector table when possible and fuses ranks with weighted RRF. It
prefers a remote table only when one exists and transmission is explicitly
allowed; otherwise it tries the matching local fallback. If neither vector path
runs, it returns BM25/symbol leads with `degraded: true` and diagnostics.

`pathFilter` is a relative-path glob. Windows path matching is case-insensitive;
symbol matching remains case-aware. `includeContent` adds complete indexed chunk
content and should be used sparingly. `rerank` accepts `off`, `on`, or `auto`;
`auto` is currently effectively off because no benchmark approval exists, and
`on` requires remote consent.

Each result includes chunk ID, codebase, relative path, line range, symbol,
`symbolMatchKind` (`"definition"`, `"reference"`, or `null`), chunk type,
language, snippet, lexical/vector/symbol ranks and scores where available, fused
score, optional reranker score, active embedding fingerprint, last-index
timestamp, and degraded state.

## `search_symbol`

```json
{
  "query": "refreshAccessToken",
  "codebase": "optional-name-or-id",
  "limit": 8,
  "pathFilter": "src/**",
  "language": "typescript",
  "includeTests": true
}
```

Performs exact and fuzzy identifier ranking without embeddings or remote access.
The query is limited to 256 characters. Exact case-sensitive definitions are
favored, then fuzzy definitions; bounded textual reference/caller chunks are
returned as likely references. Inspect `symbolMatchKind` and verify the live
source because textual references are not a full language-server call graph.
Use this tool for functions, types, classes, constants, and likely references
rather than broad behavioral questions.

## `search_git_history`

```json
{
  "query": "why retry delay changed",
  "codebase": "optional-name-or-id",
  "limit": 8,
  "pathFilter": "src/client/**",
  "dateFrom": "2025-01-01",
  "dateTo": "2026-12-31",
  "author": "optional author substring",
  "commitType": "fix"
}
```

Searches only codebases indexed with `includeGitHistory: true`. This release's
history retrieval is lexical BM25; results explicitly report
`retrieval: "lexical"` and `semanticScore: null`. Results contain commit SHA,
time, redacted author metadata, subject, changed paths/types, bounded redacted
excerpt, change counts, commit type, and lexical score. Date filters accept
ISO-8601 timestamps or `YYYY-MM-DD` dates (`dateTo` in `YYYY-MM-DD` format is
inclusive through the end of that UTC day, and timestamps with timezone offsets
are compared by instant).

## `get_chunk`

```json
{
  "chunkId": "stable-chunk-id",
  "codebase": "optional-name-or-id"
}
```

Returns one complete indexed chunk and its provenance. Supply `codebase` when
searching several indexes could make the lookup ambiguous.

## `get_context`

```json
{
  "chunkId": "stable-chunk-id",
  "codebase": "optional-name-or-id",
  "before": 1,
  "after": 1
}
```

Returns the target and adjacent chunks from the same indexed file in source
order. `before` and `after` each range from 0 through 20 and default to 1.

## `get_file`

```json
{
  "codebase": "name-or-stable-id",
  "relativePath": "src/auth/refresh-token.ts",
  "startLine": 1,
  "endLine": 120
}
```

Reads only a regular file already present in the active manifest and still
inside the canonical codebase root. The path is relative; absolute paths,
traversal, symlink escape, and unindexed files are rejected. The result reports
the exact returned range, indexed/current SHA-256, and `stale`. An entire file
larger than the response budget requires an explicit bounded line range; even a
range is rejected if it exceeds the response budget. The current file is also
read through the configured maximum-file-byte bound, so a file that grew beyond
that limit is rejected even when a small line range was requested.

## `index_status`

```json
{
  "codebase": "optional-name-or-id",
  "checkProviders": false,
  "allowRemoteSourceTransmission": false
}
```

Returns indexing phase/progress/failure, active generation and table counts,
FTS/vector readiness, vector fingerprints, Git state, staging/stale-generation
counts, last success, watcher state, and local-fallback availability.

Provider checks are skipped by default. When requested, local health verifies
the model and runs a synthetic embedding, which can be slow on a cold CPU.
Remote health sends only a synthetic query and only when explicit transmission
consent is true; it never sends repository content.

`staleFileEstimate` compares bounded active-manifest size/mtime metadata with
the live canonical files and includes a pending watcher change as at least one
stale file. It is an estimate; `get_file` hashes or an authoritative
`update_index` provide definitive reconciliation. The last redacted indexing
failure is persisted across server restarts and cleared by a successful commit.

## `prepare_local_fallback`

```json
{
  "codebase": "name-or-stable-id"
}
```

Explicitly builds or refreshes a MiniLM table for the active lexical generation
without transmitting source. The pinned model must already pass local bundle
verification. The operation writes derived index data and can take substantial
CPU time; ordinary search never invokes it automatically.

## `clear_index`

Delete exactly one vector fingerprint:

```json
{
  "codebaseName": "exact-codebase-name",
  "fingerprintId": "64-lowercase-hex-characters",
  "allIndexes": false
}
```

Delete all derived index data for the exact codebase:

```json
{
  "codebaseName": "exact-codebase-name",
  "allIndexes": true
}
```

Exactly one of `fingerprintId` or `allIndexes: true` is required. Destruction
accepts the exact codebase name, not a stable ID, and refuses ambiguous names.
Removing one vector table creates and activates a new generation preserving the
other compatible data; deleting all indexes removes the registered derived data
for that codebase. Source repositories and model caches are not deleted.

## Response and error envelope

Successful tools return a text content item containing formatted JSON. Errors
set MCP `isError: true` and contain a redacted message. If serialized output
would exceed the configured budget, the server returns valid JSON with
`truncated`, `originalChars`, a notice, and a bounded preview rather than cutting
a protocol frame. Narrow the codebase/path/query/limit or request a smaller line
range when this occurs.
