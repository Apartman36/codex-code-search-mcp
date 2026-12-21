# Upstream Findings

## Research method

Six repositories were cloned under the Windows temporary directory and inspected at exact commits. The clones are outside the project and ignored by Git. Repository metadata, manifests, source, tests, workflows, and license files were reviewed. The upstream test suites and their external services were not executed; local feasibility tests exercised the dependencies selected here.

## `zilliztech/claude-context`

This is the strongest source for operational TypeScript abstractions. It separates embedding, vector-store, splitting, synchronization, and MCP layers; supports cancellation/status; performs real sparse/dense RRF in Milvus; and tests Windows builds in CI. Its incremental Merkle snapshots still require a full repository hash scan, its trigger watcher is not a recursive repository watcher, and it has no Git-history or exact-symbol search.

Adopted concepts: provider boundaries, cancellation/status, real lexical+dense fusion, snapshot reconciliation, Windows CI matrix. Rejected: Milvus/Zilliz requirement, root-focused ignore behavior, and service-first deployment.

Source: [pinned tree](https://github.com/zilliztech/claude-context/tree/6fc318b4e3ce58e2898b00a9c3538ead9e24dee5).

## `teknologika/mcp-codebase-search`

This project has the clearest retrieval workflow: compact results lead to explicit chunk, adjacent-chunk, and bounded file calls; indexes expose freshness and statistics. It also provides a useful current-diff-to-chunk idea. Its actual search is vector-only, symbol discovery scans stored chunks, there is no watcher or history index, and source build scripts are POSIX-specific. A failed embedding item can misalign sequential batch outputs.

Adopted concepts: thin search leads, follow-up context/file tools, staleness, and current-diff correlation. Rejected: vector-only core, O(all chunks) symbols, UI/server surface, and source reuse while the repository lacks the referenced license file.

Source: [pinned tree](https://github.com/teknologika/mcp-codebase-search/tree/169ef6ca3abd57b864e36578fa6a33f7fc25580d).

## `mhalder/qdrant-mcp-server`

This is the best Git-history prior art: it extracts bounded commit metadata/diffs, incrementally indexes new commits, correlates code and history, and searches multiple repositories with RRF. Its test/CI discipline is the strongest of the four product references. The dependency footprint is too heavy for this task, and the class named BM25 is a fixed hashed TF-like signal rather than fitted corpus BM25.

Adopted concepts: Git extraction and status, contextual history/current-code correlation, federated identifiers, provider retry patterns. Rejected: Qdrant/Ollama/containers, twenty-tool interface, sparse implementation, and lack of Windows validation.

Source: [pinned tree](https://github.com/mhalder/qdrant-mcp-server/tree/b0759b014b4dbc128077f8936c0d573f283cbeee).

## `adam-hanna/semantic-search-mcp`

This is the closest local-first architecture: one embedded database, genuine FTS5 BM25, local vectors, RRF, and a recursive watcher. Inspection found material integrity defects: file updates are not explicitly transactional, startup reconciliation can retain deleted files, watcher overflow discards events, watcher exceptions stop the loop, and filters are inconsistent between retrieval legs. Startup also mutates Claude configuration.

The current default branch cannot be checked out on Windows because it tracks `semantic-search:cancel`, and Win32 forbids colons in path components. This is a concrete blocker, not a documentation gap.

Adopted concepts: embedded local hybrid store, RRF, recursive watch/debounce/reconcile. Rejected: direct adoption, SQLite duplication, non-atomic updates, queue loss, inflated language claim, and unrelated configuration mutation.

Source: [pinned tree](https://github.com/adam-hanna/semantic-search-mcp/tree/40a1b01511a516cc87619cfaf2ca3d7b0d7055c1).

## Official SDK and storage

The MCP SDK's current stable split package establishes `McpServer`, `registerTool`, full Standard Schema inputs, accurate annotations, server instructions, and `serveStdio(factory)`. LanceDB 0.37.1 establishes local persistence, FTS/BM25, vector search, filters, deletion, and Windows binaries. Both were exercised in the Windows spike.

- [MCP release commit](https://github.com/modelcontextprotocol/typescript-sdk/commit/cc4b41617ce3601b1290d67216ea0b194a3cd9ac)
- [LanceDB v0.37.1](https://github.com/lancedb/lancedb/tree/b89f87f206abd79a069833cee01f0c029ddb1397)

## Final synthesis

The new system uses no copied upstream application code. It combines the strongest verified concepts behind its own module boundaries: WASM semantic chunking, LanceDB generations, exact symbol fields, real BM25, separate vector spaces, RRF, privacy-gated providers, hash-reconciled watching, redacted Git history, compact retrieval tools, and Windows CI.
