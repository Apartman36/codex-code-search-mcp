# ADR-0003: Code Chunking

## Status

Accepted on 2026-08-18.

## Context

Search results need semantic units and exact line ranges, but native Tree-sitter packages currently have an unresolved runtime peer conflict between TypeScript and the JavaScript/Python grammars on npm 12.

## Options considered

- Current native `tree-sitter` bindings and grammar packages
- `web-tree-sitter` with prebuilt WASM grammars
- Regex-only parsing
- Language-server processes

## Decision

Use `web-tree-sitter@0.26.12` with `@vscode/tree-sitter-wasm@0.3.1` for TypeScript, TSX, JavaScript, JSX, and Python. Use the built-in JSON parser for structural JSON chunks and deterministic Markdown heading sections. Unsupported languages and parser failures use bounded line chunks.

Semantic chunks include leading documentation where detected, signature, symbol
hierarchy, exact line ranges, parser version, and chunker schema version.
Oversized units split into bounded line segments with modest overlap.

Stable IDs hash codebase ID, normalized case-keyed path, language, chunk type, qualified symbol, duplicate ordinal, and segment index. Content and file hashes are separate, so unrelated line movement does not change semantic IDs.

## Rationale

The WASM stack passed the Windows spike without compilers, WSL, or peer overrides. Structural JSON/Markdown parsing is more predictable than adding fragile grammars for those formats.

## Consequences

- WASM parsing is slower than native parsing but portable.
- Renaming a file or symbol intentionally changes its stable ID.
- Anonymous/fallback chunks are less stable and can use the starting line as an
  identity fallback.

## Risks

- Prebuilt grammar/runtime ABI compatibility could regress.
- Malformed or adversarial files may produce large ASTs. Input size is bounded,
  but an in-process WASM parse is not preemptively cancellable once started.

## Rejected alternatives

Forcing conflicting native peers is not production-safe. Regex-only parsing loses scope and symbols. Language servers add long-running dependencies and per-language installation burden.
