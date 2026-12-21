# Third-Party Notices

`codex-code-search-mcp` is an original implementation. The following projects and packages informed the design or are runtime dependencies.

## Design references

- `zilliztech/claude-context` at `6fc318b4e3ce58e2898b00a9c3538ead9e24dee5` (MIT): provider boundaries, cancellation/status, AST splitting, hybrid retrieval, and Windows CI patterns.
- `teknologika/mcp-codebase-search` at `169ef6ca3abd57b864e36578fa6a33f7fc25580d` (MIT declared; license file absent at the studied commit): retrieval ergonomics and staleness concepts only. No source copied.
- `mhalder/qdrant-mcp-server` at `b0759b014b4dbc128077f8936c0d573f283cbeee` (MIT): Git-history and federated-search concepts.
- `adam-hanna/semantic-search-mcp` at `40a1b01511a516cc87619cfaf2ca3d7b0d7055c1` (MIT): local hybrid-search and watcher concepts.
- `modelcontextprotocol/typescript-sdk` server 2.0.0 at `cc4b41617ce3601b1290d67216ea0b194a3cd9ac` (MIT): current stdio server API and protocol integration.
- `lancedb/lancedb` v0.37.1 at `b89f87f206abd79a069833cee01f0c029ddb1397` (Apache-2.0): embedded FTS/vector storage behavior.

All application implementation is original and concepts-only. No source,
tests, snapshots, or documentation passages were copied from these projects.

## Principal runtime components

- Model Context Protocol TypeScript server/core 2.0.0 — MIT
- LanceDB 0.37.1 and Apache Arrow 18.1.0 — Apache License 2.0
- Transformers.js 4.2.0 — Apache License 2.0
- `Xenova/all-MiniLM-L6-v2` at revision `751bff37182d3f1213fa05d7196b954e230abad9` — Apache License 2.0; downloaded separately to the user's cache
- web-tree-sitter 0.26.12 — MIT
- VS Code Tree-sitter WASM artifacts 0.3.1 — MIT package with upstream component metadata
- Zod 4.4.3 — MIT
- Chokidar 5.0.0 — MIT
- ignore 7.0.6 — MIT
- dotenv 17.4.2 — BSD-2-Clause
- Commander 15.0.0 — MIT
- p-limit 7.3.1 — MIT
- proper-lockfile 4.1.2 — MIT
- minimatch 10.2.6 — Blue Oak Model License 1.0.0

Complete dependency versions and transitive license texts are available from the committed npm lockfile and installed packages. This project does not redistribute remote OpenRouter/NVIDIA models, local model weights, upstream research clones, or index data.
