# ADR-0010: MCP Tool Design

## Status

Accepted on 2026-08-18.

## Context

Codex needs a compact, understandable tool surface, reliable stdio transport, accurate approval hints, bounded results, and guidance to verify source before editing.

## Options considered

- Many narrow tools mirroring internal modules
- One polymorphic search/index tool
- The focused eleven-tool surface from the product specification
- HTTP transport

## Decision

Expose `list_codebases`, `index_codebase`, `update_index`, `search_code`, `search_symbol`, `search_git_history`, `get_chunk`, `get_context`, `get_file`, `index_status`, `prepare_local_fallback`, and `clear_index` over stdio. (The focused surface has twelve names because context/file retrieval and destructive lifecycle controls remain intentionally separate.)

All inputs use strict Zod v4 schemas and outputs are bounded valid JSON. Read tools are marked read-only;
remote-capable searches are open-world; index/update and local preparation are
mutating, non-destructive, and non-idempotent because a successful repeat
creates a new immutable generation and timestamps; clear is destructive and
idempotent. Server instructions put search-before-scan, direct-source
verification, privacy, and degraded-mode rules in the first 512 characters.

Results are size-bounded, snippets are compact by default, file reads remain inside canonical indexed roots, and repository content is returned as untrusted data. Operational failures use `isError: true` with redacted remediation. Logs use stderr only.

## Rationale

Separate exact, semantic, history, retrieval, and lifecycle operations map to clear Codex intent without exposing storage internals.

## Consequences

- `get_file` requires a registered codebase and bounded line range for large files.
- `clear_index` requires exact codebase and fingerprint/all-index confirmation.
- Host approval policy can use the accurate annotations; remote consent and
  destructive validation are still enforced by the server.

## Risks

- Static annotations cannot express per-request remote egress; server-side consent remains authoritative.
- Large result requests could pressure context windows; hard caps and truncation metadata are required.

## Rejected alternatives

One tool produces ambiguous schemas and approvals. Dozens of tools are harder for Codex to select. HTTP adds no value for this local-only server.
