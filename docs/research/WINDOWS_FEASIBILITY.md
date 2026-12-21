# Windows Feasibility Spikes

Recorded on 2026-08-18 on Node.js `v22.23.2`, Windows NT build 26200.

## Package compatibility audit

Registry metadata was checked before installation. The implementation baseline is:

| Capability | Package | Version |
| --- | --- | --- |
| Embedded storage | `@lancedb/lancedb` | `0.37.1` |
| MCP server | `@modelcontextprotocol/server` | `2.0.0` |
| MCP core types | `@modelcontextprotocol/core` | `2.0.0` |
| Tree-sitter runtime | `web-tree-sitter` | `0.26.12` |
| Prebuilt grammars | `@vscode/tree-sitter-wasm` | `0.3.1` |
| Validation | `zod` | `4.4.3` |
| TypeScript | `typescript` | `6.0.3` |

TypeScript 7.0.2 was rejected because `typescript-eslint` 8.67.0 currently declares support only through TypeScript 6.0.x. This is a compatibility pin, not an assumption that the newest package is automatically safest.

## Native Tree-sitter spike

Installing the newest official native packages together failed deterministically under npm 12:

- `tree-sitter-javascript@0.25.0` and `tree-sitter-python@0.25.0` require `tree-sitter@^0.25.0`.
- `tree-sitter-typescript@0.23.2` requires `tree-sitter@^0.21.0`.
- npm stopped with `ERESOLVE`; the project will not hide this mismatch with `--force` or `--legacy-peer-deps`.

## WASM Tree-sitter spike

`web-tree-sitter@0.26.12` loaded the prebuilt Microsoft/VS Code grammar artifacts from `@vscode/tree-sitter-wasm@0.3.1`. The spike parsed each of the following without syntax errors and found the expected semantic node:

- TypeScript function declaration
- TSX JSX element
- JavaScript function declaration
- Python function definition

The packages install and run on Windows without WSL, Docker, Emscripten, a C++ toolchain, or native grammar compilation. Consuming the prebuilt package is Windows-safe even though rebuilding those upstream WASM artifacts has additional tool requirements.

JSON uses the built-in JSON parser and Markdown uses deterministic heading sections. This keeps their chunking structural while avoiding fragile or separately compiled grammars.

## LanceDB spike

The Windows x64 prebuilt LanceDB package loaded successfully. Against a local temporary database, the spike:

1. Created a table with string fields and fixed-size vectors.
2. Created a full-text index with `Index.fts()`.
3. Retrieved the expected authentication record with BM25 full-text search.
4. Retrieved the expected record with vector search.
5. Deleted a selected row and verified the remaining count.

No server process or external database was used.

## MCP 2.0 spike

`McpServer` from `@modelcontextprotocol/server@2.0.0` constructed successfully on Node 22 and accepted a Zod v4 input schema plus read-only/idempotent tool annotations. Production stdio startup will use `serveStdio(factory)` from `@modelcontextprotocol/server/stdio`.

## Local MiniLM spike

The four-file q8 bundle for `Xenova/all-MiniLM-L6-v2` was downloaded at pinned
revision `751bff37182d3f1213fa05d7196b954e230abad9`. All expected sizes and SHA-256
digests passed, totaling 23,685,047 bytes. Transformers.js loaded the model from
the local cache with remote model access disabled and returned normalized
384-dimensional embeddings on CPU.

One development smoke measured approximately 3,386 ms for cold load plus first
inference and 6.2 ms for a subsequent small inference. These are feasibility
measurements, not statistically sampled benchmark percentiles.

## Windows checkout finding

The requested `adam-hanna/semantic-search-mcp` repository could not be checked out normally on Windows because the current tree contains the invalid filename:

```text
src/semantic_search_mcp/skills/semantic-search:cancel/SKILL.md
```

Git objects were cloned and remain inspectable, but this is direct evidence that the upstream repository is not presently Windows-checkout-safe.

## Decision

Proceed with Node 22+, TypeScript ESM, MCP 2.0, LanceDB embedded storage,
prebuilt WASM Tree-sitter grammars, and integrity-pinned local MiniLM. Parser
failure always degrades to deterministic structural or line-based chunking.
Repository-scale synthetic performance and retrieval metrics were subsequently
executed and are recorded in `docs/benchmarks/RESULTS.md` plus the exact
`docs/benchmarks/latest.json`. The local-model feasibility smoke remains a
separate measurement from that benchmark.

## Primary references

- [MCP TypeScript SDK source](https://github.com/modelcontextprotocol/typescript-sdk)
- [LanceDB source](https://github.com/lancedb/lancedb)
- [web-tree-sitter](https://github.com/tree-sitter/tree-sitter/tree/master/lib/binding_web)
- [VS Code Tree-sitter WASM artifacts](https://github.com/microsoft/vscode-tree-sitter-wasm)
