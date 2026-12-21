# Privacy Guide

The safest operating modes keep source-derived data on the machine. A remote
provider is never private merely because its model is free.

| Mode | Data leaving the machine | Default |
| --- | --- | --- |
| Exact symbol and BM25 search | None | Available |
| Local MiniLM embedding/search | None after the model bundle is cached | Preferred semantic mode |
| Remote embedding | Query text and selected, prefixed source chunks | Denied until explicit consent |
| Remote reranking | Query text and bounded candidate chunks | `auto` is effectively off |
| Git-history lexical/local search | None | History indexing is opt-in |
| Remote Git-history embedding | Redacted commit-derived content, paths, and metadata | Separately denied |

Downloading the local model contacts Hugging Face, but it does not transmit the
repository. Once the four pinned artifacts are cached and verified, local
inference runs with remote model loading disabled.

## What remote mode sends

Remote embeddings transmit selected code chunks to OpenRouter/provider
infrastructure. The Nemotron provider adds `passage: ` to document chunks and
`query: ` to queries. Source text is therefore part of the remote request.

Remote reranking transmits the selected candidate chunks and the query. It is a
second, separate disclosure even if remote embeddings were already used.

Git-history content can contain deleted credentials or information no longer in
the working tree. Ordinary remote-source consent does not authorize remote Git
history. `GIT_HISTORY_REMOTE_EMBEDDING` defaults to false and should remain false
unless the codebase is intentionally classified for that disclosure.

## Consent and fallback

`CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION=deny` is the default. Set it to `allow`
only when the repository owner has authorized provider transmission and the
content is suitable for the provider's logging policy. Per-operation consent
must also be true; default deny at either gate wins, and having a credential
alone is not consent. The standalone OpenRouter smoke is the only exception: it
sends one hard-coded harmless synthetic string and no repository content.

If remote access is denied, rate-limited, unauthorized, unavailable, malformed,
or fingerprint-incompatible, the server uses an already compatible local index
when one exists. Otherwise it reports lexical-only degraded mode. It does not
silently build a large local fallback during search and never mixes MiniLM and
Nemotron vectors.

## Data retained locally

The application data directory contains:

- registry and generation manifests;
- source-derived chunk text, snippets, paths, symbols, and file hashes;
- BM25/full-text indexes;
- per-fingerprint vectors;
- optional redacted Git-history records; and
- the local model cache, unless configured elsewhere.

Deleting a local index does not delete the repository, recall prior remote
requests, remove provider-side logs, or erase backups. Use `clear_index` only
with the exact codebase and fingerprint confirmation described in
[MCP_TOOLS.md](MCP_TOOLS.md).

## Logs and diagnostics

Logs may disclose operational metadata such as canonical repository paths,
provider choice, timings, counts, and error categories. They must not include
source chunks, vectors, request bodies, authorization headers, or credential
values. Standard error is intended for local diagnostics; standard output is
reserved for MCP.

Secret scanning and redaction reduce accidental leakage but cannot recognize
every proprietary datum or obfuscated credential. Repository classification and
explicit authorization remain human responsibilities.
