# Development Guide

## Prerequisites

- 64-bit Node.js 22.12 or newer
- npm 10 or newer
- Git
- PowerShell 7 recommended on Windows

No WSL, Docker, Python, GPU, compiler, or database server is required.

## Set up

```powershell
git clone <repository-url>
Set-Location .\codex-code-search-mcp
npm ci
npm run typecheck
npm test
npm run build
```

Use `.env.example` as a variable-name reference, but keep real credentials in
an ignored `.env` or the parent process environment. Local-only development
does not need OpenRouter credentials.

## Architecture map

| Area | Responsibility |
| --- | --- |
| `src/scanning` | deterministic, ignore-aware, binary/secret-safe source discovery |
| `src/parsing` | WASM Tree-sitter semantic chunks and deterministic fallbacks |
| `src/embeddings` | provider contract, pinned local MiniLM, gated OpenRouter, fingerprints/retry |
| `src/storage` | LanceDB schemas, writer locks, staged generations, activation/validation |
| `src/search` | exact symbols, BM25/vector candidates, RRF, filters/diversity |
| `src/reranking` | optional consent-gated free remote reranker |
| `src/indexing` | full/incremental orchestration and progress state |
| `src/watcher` | debounced event hints plus reconciliation metadata |
| `src/git` | bounded no-shell Git extraction, redaction, lexical history search |
| `src/mcp` | schemas, annotations, bounded structured tool results |
| `src/cli` | local command-line interface |

The MCP server owns stdout. Production server code must route structured logs
to stderr and must not use `console.log`.

## Common commands

```powershell
npm run typecheck
npm run lint
npm run test:unit
npm run test:integration
npm run test:e2e
npm run test:coverage
npm run build
npm run check:secrets
npm run pack:dry-run
```

Local model and benchmark commands:

```powershell
npm run model:download
npm run model:verify
npm run smoke:local-embedding
npm run benchmark
```

`npm run smoke:openrouter` is manual, credentialed, and synthetic-only. It is
not part of regular CI and must never be changed to send repository content.

## Tests

- Unit tests isolate configuration/security, scanner, chunker, ranking,
  fingerprints, provider faults, and local model manifests.
- Integration tests use temporary directories and the committed synthetic
  fixture. They must not depend on network access or a credential.
- End-to-end MCP tests capture stdout and verify valid protocol frames while
  diagnostics remain on stderr.
- Retrieval evaluation uses only `tests/fixtures/sample-codebase` and
  `tests/retrieval-evals/queries.json`.

Use temporary application data for tests. Never point a destructive test at a
developer's default data directory or a real source repository.

## Adding a language

Prefer a grammar already shipped by the pinned VS Code Tree-sitter WASM bundle.
Add language detection, semantic node mappings, parser-failure fallback, and
Windows tests. Do not introduce native grammar peer-dependency conflicts or a
compiler requirement. A chunker behavior change increments the chunker schema
and forces fingerprint-isolated reindexing.

## Changing providers or models

Treat this as an architecture, privacy, supply-chain, and migration change.
Record exact model/revision, output dimension, pooling/normalization, prefixes,
data policy, price/routing constraints, artifact hashes where available, and
failure behavior. Update the complete fingerprint and retrieval evaluations.
Never make an existing vector table appear compatible by changing metadata.

## Dependency changes

Pin direct versions, review `package-lock.json`, licenses, native/optional
packages, lifecycle scripts, and advisories. Then run:

```powershell
npm ci
npm audit --audit-level=high
npm run lint
npm run typecheck
npm test
npm run build
npm run pack:dry-run
```

Do not use `--force` or `--legacy-peer-deps` to hide an incompatibility. The
current `adm-zip` and `sharp` overrides are deliberate advisory remediations and
must be revalidated when their dependency chains change.

## Documentation and decisions

Material architecture changes require an ADR under `docs/architecture` with
status, context, options, decision, rationale, consequences, risks, and rejected
alternatives. Update configuration, tool, privacy, security, index-format,
troubleshooting, benchmark, and third-party notices alongside the code.

Before opening a contribution, run the release-relevant local gates in
[RELEASE.md](RELEASE.md) and confirm `git diff --check` is clean.
