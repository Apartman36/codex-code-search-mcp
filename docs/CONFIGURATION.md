# Configuration

Configuration is read from the process environment and, by default, the
project-root `.env` file. Environment values already present in the process take
precedence over `.env`. Do not put credentials in `.codex/config.toml`.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `CODE_SEARCH_DATA_DIR` | `%LOCALAPPDATA%\codex-code-search-mcp` | Application data root |
| `CODE_SEARCH_MODEL_CACHE_DIR` | `<data-dir>\models` | Integrity-pinned local model cache |
| `CODE_SEARCH_MAX_FILE_BYTES` | `1048576` | Maximum source file size accepted by scanning |
| `CODE_SEARCH_MAX_FILES` | `50000` | Maximum files visited in one repository scan |
| `CODE_SEARCH_MAX_TOTAL_SOURCE_BYTES` | `134217728` | Maximum decoded source bytes accepted in one scan |
| `CODE_SEARCH_MAX_CHUNKS` | `20000` | Maximum chunks in one generation before activation |
| `CODE_SEARCH_MAX_RESPONSE_CHARS` | `80000` | MCP response character budget |
| `CODE_SEARCH_DEFAULT_RESULT_LIMIT` | `8` | Default search result count |
| `CODE_SEARCH_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error` on stderr |
| `CODE_SEARCH_WATCHER_ENABLED` | `true` | Attach watchers in the long-running MCP process for indexes without remote vectors |
| `CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION` | `deny` | Global remote-source gate: `allow` or `deny` |
| `OPENROUTER_API_KEY` | unset | Preferred OpenRouter credential name |
| `openrouter_api_key` | unset | Legacy alias; ignored when uppercase is present |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | OpenRouter-compatible HTTPS API base URL; remote providers reject other schemes |
| `OPENROUTER_EMBEDDING_MODEL` | `nvidia/nemotron-3-embed-1b:free` | Exact supported remote embedding model |
| `OPENROUTER_ALLOW_PAID_FALLBACK` | `false` | Safety invariant; `true` causes startup validation to fail |
| `OPENROUTER_RERANK_ENABLED` | `auto` | `off`, `on`, or evidence-gated `auto` |
| `OPENROUTER_RERANK_MODEL` | `nvidia/llama-nemotron-rerank-vl-1b-v2:free` | Exact free reranker |
| `LOCAL_EMBEDDING_MODEL` | `Xenova/all-MiniLM-L6-v2` | Integrity-pinned local model identifier |
| `LOCAL_EMBEDDING_REVISION` | `751bff37182d3f1213fa05d7196b954e230abad9` | Integrity-pinned revision |
| `GIT_HISTORY_REMOTE_EMBEDDING` | `false` | Reserved independent remote-history gate; current history retrieval is local lexical BM25 |

Positive integer limits reject zero, negative, fractional, or non-numeric
values. Boolean values accept `1`, `true`, `yes`, `on`, `0`, `false`, `no`, or
`off` case-insensitively; any other value fails startup validation. Blank
template values for `CODE_SEARCH_DATA_DIR`, `CODE_SEARCH_MODEL_CACHE_DIR`,
`OPENROUTER_API_KEY`, `openrouter_api_key`, and `OPENROUTER_BASE_URL` are
treated as unset.

This build accepts only the pinned local model and revision, q8 inference on
CPU, and 384-dimensional normalized output. Changing the model variables to a
different value is not a supported way to swap models; it fails closed.

## Minimal local-only `.env`

No credential is required:

```dotenv
CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION=deny
OPENROUTER_RERANK_ENABLED=off
```

Download and verify the local model separately:

```powershell
npm run model:download
npm run model:verify
```

## Explicit remote configuration

Only use this for source approved for provider transmission:

```dotenv
OPENROUTER_API_KEY=replace-with-a-real-key-outside-source-control
CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION=allow
OPENROUTER_EMBEDDING_MODEL=nvidia/nemotron-3-embed-1b:free
OPENROUTER_ALLOW_PAID_FALLBACK=false
OPENROUTER_RERANK_ENABLED=off
GIT_HISTORY_REMOTE_EMBEDDING=false
```

The placeholder above is illustrative and must not be committed with a real
value. Remote indexing, query embedding, reranking, and remote health checks
also require explicit per-operation consent. Both the global environment gate
and the individual operation gate must allow transmission; default deny at
either gate wins. The standalone synthetic smoke is the only exception and
sends no repository content. See [PRIVACY.md](PRIVACY.md).

## Application-data relocation

To move indexes and model cache to a dedicated local drive:

```dotenv
CODE_SEARCH_DATA_DIR=D:\codex-code-search-data
CODE_SEARCH_MODEL_CACHE_DIR=D:\codex-code-search-models
```

Use a user-owned local filesystem. Network shares and synchronized folders can
weaken lock and atomic-rename assumptions and are not release-validated. Keep
the Windows data path reasonably short: a direct probe of a deeply nested data
root failed inside LanceDB transaction persistence with Windows `os error 3`.
There is no startup path-length preflight in this release.

## Capacity limits

The defaults fail the build before activation after 50,000 visited files,
128 MiB of accepted decoded source, or 20,000 chunks. The per-file limit is
1 MiB. These controls bound repository-driven work; they are not disk-space or
elapsed-time reservations. The application does not preflight free disk space,
and staging plus the retained prior generation can temporarily require more
space than the final active generation.

## Project-scoped Codex configuration

The checked-in `.codex/config.toml` launches `dist/server.js` with Node and an
explicit working directory. It contains no secret. Build before connecting:

```powershell
npm run build
codex --strict-config -C "C:\path\to\codex-code-search-mcp" mcp list
codex -C "C:\path\to\codex-code-search-mcp" mcp get codebase_search
```

Restart or reconnect the Codex client after changing MCP configuration or
rebuilding the server.
