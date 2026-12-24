# Changelog

All notable changes to `codex-code-search-mcp` are documented in this file.

## 1.0.0 - 2026-12-24

- **Continuous Fuzzing, Signed Releases, and MCP Registry Metadata (`.clusterfuzzlite/`, `fuzz/`, `.github/workflows/cifuzz.yml`, `.github/workflows/release.yml`, `server.json`):**
  - Added ClusterFuzzLite continuous fuzzing with Jazzer.js targeting untrusted secret redaction (`src/security/redaction.ts`, `src/git/redaction.ts`) and bounded MCP JSON response framing (`src/mcp/response.ts`).
  - Added SHA-pinned signed release workflow (`.github/workflows/release.yml`) producing npm release tarballs with keyless OIDC Sigstore signatures (`.sigstore.json`) and SLSA v1.0 build provenance attestations (`.intoto.jsonl`).
  - Added Official MCP Registry metadata (`server.json`, `package.json` `mcpName`, `README.md` marker, and OCI image label) for `io.github.Apartman36/codex-code-search-mcp`.
  - Upgraded MCP SDK (`@modelcontextprotocol/server`, `@modelcontextprotocol/client`), Vitest, minimatch, and pinned transitive dependency overrides to eliminate known OSV advisories.

- **Configuration and Redaction Hardening (`src/config/config.ts`, `src/security/redaction.ts`, `src/git/redaction.ts`, `src/git/history.ts`, `src/git/process.ts`):**
  - Treated blank `.env` template values (`CODE_SEARCH_DATA_DIR`, `CODE_SEARCH_MODEL_CACHE_DIR`, `OPENROUTER_API_KEY`, `openrouter_api_key`, `OPENROUTER_BASE_URL`) as unset so copied `.env.example` files never resolve data directories to `process.cwd()` or mask legacy key fallback.
  - Expanded secret redaction to cover `gho_`/`ghu_`/`ghs_`/`ghr_` GitHub tokens, general scheme credential URLs (`postgres://`, `mongodb+srv://`, `redis://`, `mysql://`, `amqp://`), truncated `DSA`/`ENCRYPTED`/`PGP` private key headers, and longest-first configured secret matching.
  - Hardened Git execution with `-c core.fsmonitor=false` and `-c core.untrackedCache=false`, verified file/executable/non-UNC constraints on explicit `gitExecutable` overrides, and included author redaction findings in `redactedCommits` statistics.
  - Added canonical post-`realpath` UNC/device path rejection in `canonicalDirectory` on Windows.
- **Search, Scanner, Chunker, and MCP Response Fixes (`src/search/search-service.ts`, `src/scanning/scanner.ts`, `src/parsing/chunker.ts`, `src/mcp/response.ts`):**
  - Fixed N+1 manifest reads in `searchGitHistory` (moving generation validation out of the per-hit loop) and fixed inclusive `YYYY-MM-DD` `dateTo` bounds and timezone-aware ISO timestamp filtering.
  - Fixed `getFile` manifest lookup to use O(1) prototype-safe `Object.hasOwn` with `relativePathKey` normalization (`./` and NFC paths), guarded `getContext` against missing chunk index, and prevented false `degraded: true` when a compatible vector query succeeds with zero filtered hits.
  - Fixed call-stack overflow in `looksMinified` on files with >125k lines, fixed `isInsideOrEqual` prefix handling for `..`-prefixed subdirectories under `excludedAbsoluteRoots`, and replaced array-spread `\uFFFD` counting with an O(1)-allocation scan.
  - Fixed nested Markdown fenced code blocks in `markdownChunks` and cleared sticky rejected WASM init/grammar promises on load failure.
  - Fixed `boundedJson` in `src/mcp/response.ts` so shared non-circular objects (DAGs) are not falsely marked `<circular>`, and guaranteed `text.length <= maxChars` even under heavy JSON escaping expansion.
- **Storage, Provider, Watcher, and Resource-Leak Fixes (`src/storage/lance-store.ts`, `src/storage/validation.ts`, `src/utils/atomic-file.ts`, `src/embeddings/*`, `src/reranking/*`, `src/indexing/indexer.ts`, `src/logging/logger.ts`, `src/mcp/watcher-manager.ts`, `src/watcher/codebase-watcher.ts`):**
  - Closed LanceDB `Connection` handles in `finally` if `openTable` fails across all 9 read methods, made `commitGeneration` self-heal when `registry.json` is corrupt, and validated optional `git.cursor` metadata in `validateManifest`.
  - Cleaned up orphaned `.tmp` files in `writeFileAtomic` on failed writes/renames.
  - Cleared sticky rejected pipeline/root state in `MiniLmEmbeddingProvider`, cancelled unconsumed HTTP error bodies in `OpenRouterEmbeddingProvider`, `OpenRouterReranker`, and `scripts/download-local-model.ts`, released stream reader locks in `readBoundedJsonResponse`, removed `abort` listeners after normal retry sleep, and rejected blank `Retry-After` headers.
  - Hardened `WatcherManager.#verifyPath` with `O_NOFOLLOW`, bounded reads, and file-identity checks; aligned watcher secret filename exclusions with scanner hard exclusions; guarded logger serialization against circular/BigInt fields and envelope key clobbering; fixed monotonic chunking progress and failure reporting in `prepareLocalFallback`.
- **GitHub Security Automation and Container Hygiene (`.github/`, `Dockerfile`, `.dockerignore`, `AGENTS.md`, `README.md`):**
  - Pinned all GitHub Actions in `ci.yml` and `openrouter-smoke.yml` to full 40-character commit SHAs with `persist-credentials: false`.
  - Added SHA-pinned CodeQL (`javascript-typescript`), OpenSSF Scorecard, Dependabot (`npm`, `github-actions`, `docker`), and `.github/SECURITY.md`.
  - Pinned `Dockerfile` base image by SHA-256 digest, switched runtime to non-root `USER node`, and added `.dockerignore`.
  - Removed personal workflow notes from `AGENTS.md` and updated repository security/release documentation.

## 0.1.0 - 2026-08-21

- Initial public release of `codex-code-search-mcp`:
  - Embedded LanceDB lexical BM25 + fingerprint-isolated vector storage with atomic staged generations.
  - WASM Tree-sitter semantic chunking (TypeScript, TSX, JavaScript/JSX, Python) plus Markdown, JSON, and deterministic line fallbacks.
  - Integrity-pinned offline CPU MiniLM (`Xenova/all-MiniLM-L6-v2`) and two-gate consent-controlled free OpenRouter/NVIDIA support.
  - Opt-in bounded, redacted Git history indexing and 12 strict-schema MCP tools over stdio plus Windows-friendly CLI.
