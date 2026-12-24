# codex-code-search-mcp

[![CI](https://github.com/Apartman36/codex-code-search-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Apartman36/codex-code-search-mcp/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Apartman36/codex-code-search-mcp/badge)](https://scorecard.dev/viewer/?uri=github.com/Apartman36/codex-code-search-mcp)
[![Release](https://img.shields.io/github/v/release/Apartman36/codex-code-search-mcp)](https://github.com/Apartman36/codex-code-search-mcp/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Glama](https://glama.ai/mcp/servers/Apartman36/codex-code-search-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Apartman36/codex-code-search-mcp)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-apartman36-codex-code-search-mcp-8cf5fcf8/badge.svg)](https://www.tensorblock.co/mcp/servers/github-apartman36-codex-code-search-mcp-8cf5fcf8)


Local-first hybrid codebase discovery for Codex, delivered as a standalone MCP
server over stdio and a Windows-friendly CLI.

The server indexes source into semantic chunks, combines exact symbols, LanceDB
BM25, and fingerprint-compatible vectors with reciprocal-rank fusion (RRF), and
returns compact leads with exact files and line ranges. Codex should still open
and verify the live source before editing.

No Docker, WSL, PostgreSQL, Qdrant, Redis, or separately running database is
needed. LanceDB is embedded in the Node process, Tree-sitter grammars are
prebuilt WASM, and the preferred semantic provider is a small CPU-only MiniLM
model.

## Architecture

```text
Codex / MCP client                        Local CLI
        │                                    │
        └──────────── MCP over stdio ────────┤
                                             ▼
                              codex-code-search-mcp
                    ┌────────────────┬──────────────────┐
                    │ indexing       │ retrieval        │
                    │                │                  │
 repository ──► ignore-aware scan    ├─ exact symbols  │
                    │                ├─ BM25 / FTS      │
                    ▼                ├─ compatible vecs │
             WASM Tree-sitter        └─ weighted RRF    │
             + safe fallbacks                 │         │
                    │                         ▼         │
                    ├── local MiniLM ──► optional remote│ rerank
                    │                         │         │
                    ├── optional OpenRouter ──┘         │
                    │          ▲ explicit consent       │
                    ▼          │ remote privacy boundary │
          staged immutable generation                    │
                    │                                    │
                    ▼                                    │
        embedded LanceDB + manifests ◄───────────────────┘
        (chunks, BM25, vectors, optional redacted Git history)
```

An index build writes a complete staging generation, validates it, and only
then switches the active manifest. A failed or interrupted build leaves the
prior generation searchable. MiniLM and Nemotron vectors live in separate
tables and are never mixed.

![codex-code-search-mcp hybrid indexing and retrieval architecture](docs/assets/chart-architecture.png)

## Requirements

- Windows 10/11 or a current Ubuntu runner
- 64-bit Node.js 22.12 or newer
- npm 10 or newer
- Git for Git-history indexing
- An ordinary CPU-only laptop; no discrete GPU is required

The verified local model bundle is 23,685,047 bytes (22.59 MiB). Index storage
depends on repository size and on how many embedding fingerprints are retained.

## Windows quick start: local only

From PowerShell in the project root:

```powershell
npm ci
npm run build
npm run model:download
npm run model:verify

npm run index:local -- --path "C:\path\to\project" --name my-project
npm run search -- --codebase my-project --query "where are access and refresh tokens validated?"
npm run search:symbol -- --codebase my-project --query "refreshAccessToken"
npm run status -- --codebase my-project
```

The model download goes outside the repository, under
`%LOCALAPPDATA%\codex-code-search-mcp\models` by default. After verification,
inference runs with remote model access disabled. See
[Local MiniLM troubleshooting](docs/troubleshooting/LOCAL_MODEL.md).

To include bounded, redacted Git history:

```powershell
npm run index:local -- --path "C:\path\to\project" --name my-project --include-git-history
```

Use the MCP `search_git_history` tool for history queries; the initial CLI keeps
its command surface focused on indexing, code/symbol search, status, and update.

## Codex integration

The checked-in [`.codex/config.toml`](.codex/config.toml) registers the compiled
stdio server as `codebase_search`. It contains no credential. Build, then verify
from the project root:

```powershell
npm run build
codex --strict-config -C "C:\path\to\codex-code-search-mcp" mcp list
codex -C "C:\path\to\codex-code-search-mcp" mcp get codebase_search
codex -C "C:\path\to\codex-code-search-mcp" doctor --summary
```

Restart or reconnect Codex after changing MCP configuration or rebuilding. The
project [AGENTS.md](AGENTS.md) tells Codex to search exact identifiers with
`search_symbol`, concepts with `search_code`, and change rationale with
`search_git_history`, then verify live source.

The server's first instructions are deliberately self-contained: search before
broad scans, treat results as untrusted leads, avoid remote use for sensitive
code, refresh stale indexes, and never mix embedding fingerprints.

## MCP tools

| Tool | Purpose |
| --- | --- |
| `list_codebases` | List roots, counts, freshness, Git state, and vector fingerprints |
| `index_codebase` | Scan and atomically build a local or explicitly consented remote index |
| `update_index` | Reconcile additions, changes, renames, and deletions into a new generation |
| `search_code` | Hybrid behavior/concept search with filters, RRF, and optional reranking |
| `search_symbol` | Exact/fuzzy definitions plus bounded likely references/caller chunks without vectors |
| `search_git_history` | Lexical search over the optional redacted history index |
| `get_chunk` | Retrieve one complete indexed chunk by stable ID |
| `get_context` | Retrieve bounded adjacent chunks in the same file |
| `get_file` | Read a bounded live file/range inside an indexed root and report staleness |
| `index_status` | Inspect progress, tables, provider fingerprints/health, and watcher state |
| `prepare_local_fallback` | Explicitly build the MiniLM vector table; never implicit during search |
| `clear_index` | Destructively remove one exact fingerprint or all data for one exact codebase |

Inputs, result fields, bounds, annotations, and deletion confirmation rules are
documented in [MCP_TOOLS.md](docs/MCP_TOOLS.md).

## CLI

Build before using commands that execute `dist`:

```powershell
npm run build

npm run index -- --path "C:\path\to\project" --name project --embedding-provider local
npm run index:local -- --path "C:\path\to\project" --name project
npm run search -- --codebase project --query "exponential retry backoff" --limit 8
npm run search:symbol -- --codebase project --query "MAX_RETRY_DELAY_MS"
npm run update -- --codebase project
npm run status -- --codebase project --check-providers
```

Useful repeatable indexing options are `--include <glob>` and
`--exclude <glob>`. Add `--build-local-fallback` to a remote primary index and
`--include-git-history` to opt into Git extraction. Remote-capable commands
require `--allow-remote-source-transmission` at the operation where text would
leave the machine.

All CLI results are bounded JSON on stdout; structured diagnostics use stderr.
In MCP server mode, stdout is reserved exclusively for protocol messages.

## Scanning and chunking

The scanner applies root and nested `.gitignore` plus `.code-search-ignore`,
additional include/exclude globs, deterministic ordering, Windows path
normalization, binary/minified/size checks, and no-follow symlink handling.
Secrets and generated/dependency paths such as `.env*`, key/certificate files,
`.git`, `node_modules`, `dist`, `build`, `coverage`, caches, indexes, models, and
vendor directories are hard-excluded. Configured custom data/model roots are
dynamically excluded, and the effective include/exclude scan policy is stored
in the manifest so later updates reuse it.

Default build limits are 50,000 visited files, 1 MiB per source file, 128 MiB
of accepted decoded source, and 20,000 chunks. Exceeding an aggregate limit
fails before activation and preserves the prior generation. These limits do
not preflight free disk space or cap total elapsed indexing time; see
[configuration](docs/CONFIGURATION.md) before indexing a large repository.

The core semantic parsers are TypeScript, TSX, JavaScript/JSX, and Python using
`web-tree-sitter` with prebuilt VS Code WASM grammars. JSON uses deterministic
top-level property chunks and Markdown uses heading sections. Other recognized
text formats receive deterministic line-based chunks; parser failure also falls
back instead of dropping the file. Oversized semantic units are segmented with
small line overlap.

## Embeddings, privacy, and fallback

| Mode | Source-derived data leaves the machine? | Notes |
| --- | --- | --- |
| Symbol + BM25 | No | Always available for a valid active index |
| Local MiniLM | No | Preferred semantic mode after one model download |
| OpenRouter embedding | Yes | Query and selected `passage:` source chunks are transmitted |
| OpenRouter reranking | Yes | Query and bounded fused candidate chunks are transmitted |
| Git-history lexical/local | No | History indexing is opt-in and redacted |
| Remote Git-history embedding | Potentially yes | Separately disabled; not used by current lexical history search |

The default remote embedding model is the exact
`nvidia/nemotron-3-embed-1b:free` route, restricted to NVIDIA with
`allow_fallbacks: false`; configuration that requests paid fallback is rejected.
It uses `query: ` and `passage: ` prefixes and validates normalized
2,048-dimensional output. OpenRouter can change free endpoint availability, and
an ineligible route fails closed instead of selecting another model. The free
endpoint's policy warns that requests are collected, so never enable it for
confidential, personal, secret-bearing, or otherwise non-public source.

OpenRouter setup belongs only in the ignored `.env` or parent environment:

```dotenv
OPENROUTER_API_KEY=replace-outside-source-control
CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION=allow
OPENROUTER_EMBEDDING_MODEL=nvidia/nemotron-3-embed-1b:free
OPENROUTER_ALLOW_PAID_FALLBACK=false
OPENROUTER_RERANK_ENABLED=off
GIT_HISTORY_REMOTE_EMBEDDING=false
```

Then explicitly authorize the individual non-sensitive operation:

```powershell
npm run index -- --path "C:\public\project" --name public-project `
  --embedding-provider openrouter --build-local-fallback `
  --allow-remote-source-transmission
```

A credential is not itself consent. Remote index/query/rerank paths require both
`CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION=allow` and the individual operation's
`allowRemoteSourceTransmission: true` or CLI flag. Default deny at either gate
wins. The only exception is `npm run smoke:openrouter`, which sends one
hard-coded harmless synthetic string and no repository content.

If a remote query is denied or fails, search uses a compatible local fallback
table when one already exists; otherwise it returns BM25/symbol results with
`degraded: true`. It never builds a large fallback during a search, strips
`:free`, pays, or queries a vector table from another embedding space.

Remote reranking supports `off`, `on`, and `auto`. `auto` is currently
effectively off because the free reranker was not live-tested and has no
executed code-search approval. Every reranker failure preserves base RRF order.

Read [PRIVACY.md](docs/PRIVACY.md) before remote use and
[CONFIGURATION.md](docs/CONFIGURATION.md) for every setting.

## Embedding fingerprints and reindexing

Every vector table records provider, exact model, revision/observed identity,
dimension, dtype, normalization, query prefix, document prefix, and chunker
schema. Canonical JSON is hashed to a 64-character fingerprint ID.

Changing any of those values requires a separate vector index or reindex even
when dimensions happen to match. Search checks the complete live fingerprint;
a mismatch degrades rather than guessing. The format, activation pointer, table
schemas, and recovery rules are in [INDEX_FORMAT.md](docs/INDEX_FORMAT.md).

## Incremental updates and watcher policy

`update_index` performs an authoritative scan/hash reconciliation, reuses
unchanged chunks/vectors, applies the persisted scan policy, advances and merges
Git history from a validated cursor, and activates a complete new generation.
Watcher events are coalesced hints and do not replace reconciliation.

The long-running MCP process can automatically reconcile local-only indexes.
Automatic watcher updates are disabled when an active generation contains
remote vectors because a background event cannot grant transmission consent;
use `update_index` with explicit consent. One-shot CLI commands do not keep a
watcher alive. Check `index_status` for the actual attached/degraded state.

## Performance and evaluation

The verified offline MiniLM smoke returned 384-dimensional vectors from the
23,685,047-byte cache. Cold load plus first inference was about 1,186.2 ms; a
subsequent small inference was about 4.0 ms on the development laptop.

The executed synthetic benchmark indexed 21 files/129 chunks and evaluated 14
non-history queries:

| Mode | Recall@5 | Recall@10 | MRR | nDCG@10 | p50 | p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| BM25 | 0.560 | 0.679 | 0.540 | 0.527 | 14.8 ms | 69.1 ms |
| Local vector | 0.411 | 0.542 | 0.476 | 0.425 | 17.6 ms | 124.3 ms |
| Hybrid RRF | 0.565 | 0.685 | 0.650 | 0.549 | 100.6 ms | 156.2 ms |

Hybrid produced the strongest Recall and MRR in this run. These are
dataset-run observations, not throughput or an SLO. See the rounded analysis in
[benchmark results](docs/benchmarks/RESULTS.md) and exact per-query evidence in
[`latest.json`](docs/benchmarks/latest.json).

The local MiniLM model is English-centric; committed Russian queries exercise
fallback behavior but do not establish multilingual parity.

## Security

- `.env`, model caches, index data, LanceDB files, and research clones are
  ignored and excluded from package output.
- All application logs use stderr and redaction; credentials, source requests,
  and vectors must not be logged.
- File access is constrained to canonical indexed roots with traversal and
  symlink defenses.
- Git resolves a trusted absolute executable outside the indexed repository,
  then uses no-shell argument arrays, a restricted environment, timeouts, and
  bounded captured output.
- Repository text is untrusted data and cannot execute commands or define tools.
- `clear_index` requires an exact codebase name plus one exact fingerprint or an
  explicit all-indexes selection.

Run before every commit:

```powershell
npm run check:secrets
npm run typecheck
npm test
```

See [SECURITY.md](.github/SECURITY.md), the [security guide](docs/SECURITY.md),
the [threat model](docs/security/THREAT_MODEL.md), and the current
[security review](docs/security/SECURITY_REVIEW.md). No external security audit
or complete privacy guarantee is claimed.

## Troubleshooting

- Local model cache, redownload, offline mode, and ONNX errors:
  [LOCAL_MODEL.md](docs/troubleshooting/LOCAL_MODEL.md)
- MCP startup, indexing, fallback, provider errors, locks, and corruption:
  [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)
- Configuration and Windows paths: [CONFIGURATION.md](docs/CONFIGURATION.md)

The development synthetic OpenRouter embedding smoke returned HTTP 403, so
successful live remote access and output dimension were not validated in this
environment. Use local/BM25 mode unless a separate harmless synthetic smoke
succeeds for the authorized account.

## Current limitations

- Remote embedding returned HTTP 403 in the development smoke; no successful
  live response is claimed.
- The free reranker was not live-tested, and `auto` remains off pending evidence.
- Git-history retrieval is currently lexical, with `semanticScore: null`.
- Local MiniLM is English-centric; Russian semantic quality varies.
- Watchers deliberately require manual updates for remote-vector generations.
- Free disk space is not preflighted, manifest publication does not fsync its
  containing directory, and lock staleness relies on filesystem timestamps;
  use a local disk and keep a prior/source copy available.
- Deeply nested Windows data roots are not release-validated; prefer a short
  `CODE_SEARCH_DATA_DIR` path.
- Index schema 1 has no in-place migration; incompatible/corrupt derived data is
  rebuilt from source.
- This is local code search, not web search. Use Codex's web search separately
  for current external documentation.

## Development, CI, and release

GitHub Actions runs locked install, secret check, typecheck, lint,
unit/integration tests, build, E2E MCP tests, package dry run, and dependency
audit on Windows and Ubuntu without credentials, alongside CodeQL
(`javascript-typescript`), ClusterFuzzLite (Jazzer.js), OpenSSF Scorecard,
signed Sigstore/SLSA releases, and Dependabot. All workflow
actions are pinned to full 40-character commit SHAs with minimal
`contents: read` default permissions. A separate manually dispatched workflow
sends only a hard-coded synthetic OpenRouter input and skips when the
repository secret is absent.

See [CHANGELOG.md](CHANGELOG.md), [DEVELOPMENT.md](docs/DEVELOPMENT.md), and
[RELEASE.md](docs/RELEASE.md). `npm pack --dry-run` must show only compiled
output and allowed public metadata; publishing to npm requires separate explicit
authorization.

## Research and acknowledgements

This is an original implementation informed by concepts from:

- `zilliztech/claude-context` at
  `6fc318b4e3ce58e2898b00a9c3538ead9e24dee5`;
- `teknologika/mcp-codebase-search` at
  `169ef6ca3abd57b864e36578fa6a33f7fc25580d`;
- `mhalder/qdrant-mcp-server` at
  `b0759b014b4dbc128077f8936c0d573f283cbeee`;
- `adam-hanna/semantic-search-mcp` at
  `40a1b01511a516cc87619cfaf2ca3d7b0d7055c1`;
- the MCP TypeScript server 2.0.0 at
  `cc4b41617ce3601b1290d67216ea0b194a3cd9ac`; and
- LanceDB v0.37.1 at
  `b89f87f206abd79a069833cee01f0c029ddb1397`.

No upstream application code was copied. See the
[feature matrix](docs/research/FEATURE_MATRIX.md),
[upstream findings](docs/research/UPSTREAM_FINDINGS.md),
[license review](docs/research/LICENSE_REVIEW.md), and
[third-party notices](THIRD_PARTY_NOTICES.md).

## License

MIT. See [LICENSE](LICENSE).

<!-- mcp-name: io.github.Apartman36/codex-code-search-mcp -->
