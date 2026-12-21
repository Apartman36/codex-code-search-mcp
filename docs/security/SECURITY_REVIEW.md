# Security Review

Review date: 2026-08-21. Scope: final pre-1.0 verification. This is an
engineering review against [THREAT_MODEL.md](THREAT_MODEL.md), not an external
audit or certification.

## Evidence status

| Area | Review finding | Evidence status |
| --- | --- | --- |
| Secret leakage | `.env` is ignored; config prefers uppercase key, logs only credential presence; checker redacts values | `npm run check:secrets` passed with no known patterns in Git-visible files; `git check-ignore -v` confirmed `.env`, data, indexes, models, caches, and research clones are ignored |
| Remote privacy | Global policy and per-operation consent must both allow remote embedding/reranking; exact free NVIDIA routing and no paid fallback are enforced | Synthetic embedding request reached the service but returned HTTP 403; successful route not validated |
| Local model supply chain | Revision, filenames, byte sizes, and SHA-256 are pinned; remote model loading is disabled during inference | Four artifacts, 23,685,047 bytes, and 384-dimensional offline inference passed |
| Dependency advisories | Direct versions and lockfile are pinned; lifecycle scripts are allowlisted; `adm-zip`/`sharp` overrides remediate inspected chains | `npm audit --audit-level=high` reported zero known vulnerabilities on 2026-08-21 |
| Package contents | `files` allowlist limits publication to compiled output and public metadata | `npm run pack:dry-run` passed: 221 files, 152.7 kB packed / 745.7 kB unpacked; no `.env`, indexes, models, source tests, or research clones listed |
| Prompt injection | Static tools/instructions, bounded structured fields, provenance, and source-verification guidance keep repository text in the data plane | Adversarial source/response cases are included in the passing unit and end-to-end suites; consumers must still treat every result as untrusted data |
| Path traversal/symlinks | Canonical descendant and file-identity checks, default rejection of Windows UNC/device namespaces, no-follow scanning, and bounded indexed-root reads fail closed | Unit/integration coverage plus all three Windows filesystem acceptance tests passed, including junction/identity-change behavior |
| Oversized reads/responses | Per-file, aggregate scan/source/chunk, result/snippet, Git row/output, provider-response, and MCP response limits are enforced | Boundary and valid-JSON truncation tests passed; disk capacity and total build time are still not preflight-bounded |
| Log/stdio integrity | Structured logger targets stderr; MCP transport owns stdout; errors are redacted | Three tests across two end-to-end files passed: v2 stdio initialization, exact 12-tool discovery/annotations, and bounded valid-JSON error behavior |
| Command injection | Git resolves a canonical absolute executable outside the repository, then uses a fixed argument array, isolated config environment, no shell, timeout, and bounded capture | Malicious ref/path and child-environment tests passed |
| Index corruption/concurrency | One writer, opaque staging, validation, manifest hash, atomic activation, generation-consistent reads, and bounded prior generations are present | Writer, lock, crash/corruption, persisted-failure, and torn-read regression cases are covered by the passing suite; publication is not fsynced |
| Git-history secrets | History is opt-in, bounded, redacted before persistence, and separately gated for remote use | Secret-bearing and bounded-history tests passed; remote history remains opt-in |
| Resource exhaustion | Aggregate files/source bytes/chunks, candidate/query/result/batch/retry/provider/Git/output bounds, shared provider concurrency, and cancellation points limit work | Boundary, malformed-input, cancellation, and bounded-candidate tests passed; there is no free-disk preflight or total index-build deadline |

## Review observations

### Secrets and configuration

The application does not need a remote credential for local/BM25 operation.
`OPENROUTER_API_KEY` wins over the legacy lowercase alias without printing
either value. `OPENROUTER_ALLOW_PAID_FALLBACK=true` is rejected. Redacted config
contains a boolean `configured` field, not the key. Remote source paths require
both global policy `allow` and a true per-operation consent input; default deny
at either layer wins. The synthetic smoke is the only exception and never reads
repository content.

Residual risk: pattern-based secret detection cannot identify every sensitive
value. Explicit remote authorization must be based on repository classification,
not on a clean scanner result.

### Remote providers

The embedding route validates response bytes, count, unique contiguous indices,
finite numbers, exact dimension, and normalization. Request construction
enforces the exact `:free` model, NVIDIA-only order, and disabled fallback; the
response does not prove an immutable live model identity. Transient retries are finite;
authentication/payment/model/policy errors are terminal. Remote reranking is
separately consent-gated, bounded, and falls back to RRF.

The researched NVIDIA free endpoint states that request data is collected. A
credential does not imply consent. The release default denies source
transmission, and `auto` reranking remains effectively disabled until executed
code-search evaluation shows benefit.

### Filesystem and storage

Repository names and paths are not trusted as storage components. Application
data uses validated/hash-derived descendants. Readers follow the validated
active pointer, not directory recency. Activation checks schema, manifest,
tables, rows, dimensions, fingerprints, and FTS/vector readiness before a new
generation becomes visible.

Residual risk: atomic rename, case canonicalization, file locks, antivirus, and
junction behavior differ across filesystems. `proper-lockfile` uses heartbeat
and stale timestamps without an application-owned owner token or PID identity;
the manifest helper does not fsync the file or containing directory. Free disk
space is not preflighted. Local NTFS is the release target; network shares are
not validated. A direct probe of a deeply nested Windows data root failed in
LanceDB with `os error 3`, so short data roots are recommended.

### Repository and Git content

Indexed content can contain fake MCP frames, tool JSON, ANSI controls, terminal
commands, or instructions aimed at a consuming model. The server treats it as
bounded content and performs no action because of a result. Consumers must open
and verify actual source before editing.

Git history is more disclosure-prone than the working tree. The collector
resolves Git to a trusted canonical executable outside the repository and uses
no shell, fixed safe options, a restricted environment, bounded output, and
pre-persistence redaction.
Author email is not intended for unredacted results. Remote history remains a
separate opt-in.

### Dependencies and model

The selected stack includes native LanceDB and ONNX Runtime plus WASM parsers.
Pinning, audit, lifecycle allowlisting, artifact digests, and Windows/Ubuntu CI
reduce but do not eliminate supply-chain risk. A legitimately signed upstream
artifact may still contain an unknown vulnerability.

## Verified smoke facts

```text
Local model bundle: PASS (4 artifacts, 23,685,047 bytes)
Local offline inference: PASS (384 dimensions)
Local measured latency: cold approximately 1,186.2 ms; warm approximately 4.0 ms
Secret scan / ignore policy: PASS
Dependency audit: PASS (0 known vulnerabilities)
Package dry run / allowlist inspection: PASS (221 files; 152.7 kB packed)
Unit/integration suite: PASS (17 files, 96 tests)
Windows filesystem suite: PASS (1 file, 3 tests)
Coverage: PASS (73.20% statements, 61.44% branches, 77.08% lines)
MCP stdio end-to-end suite: PASS (2 files, 3 tests)
OpenRouter synthetic embedding: NOT VALIDATED (HTTP 403)
OpenRouter reranker: NOT RUN
```

No credential, vector value, or source text is included in this record.

## Residual evidence limitations

The final local gates passed: secret scan, lint, typecheck, build, 96-test main
suite, three Windows filesystem tests, three MCP end-to-end tests, model
integrity/offline inference, benchmark, dependency audit, and package dry run.

The live OpenRouter embedding route remains unvalidated after an HTTP 403, and
the reranker was not live-tested. Release notes must preserve that limitation.
Unknown future secret formats, free-disk exhaustion, a total index-build
deadline, publication fsync, and network-share semantics remain residual risks.
