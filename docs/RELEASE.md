# Release Guide

This project is prepared for an eventual npm/GitHub release but is currently
private and pre-1.0. Do not publish to npm without explicit authorization.

## Release prerequisites

- Working tree changes are understood and scoped.
- Git author name and email are supplied by the user; never invent them.
- A GitHub remote, if any, has been inspected and is not replaced automatically.
- Node/npm match the supported engine range.
- No private repository, model cache, index, research clone, `.env`, or remote
  credential is present in the package or staged diff.
- ADR, privacy, security, model, benchmark, and third-party notices match the
  implementation.

## Verification gates

Run from a clean dependency installation:

```powershell
npm ci
npm run check:secrets
npm run lint
npm run typecheck
npm run test:unit
npm run test:integration
npm run test:windows
npm run test:e2e
npm run build
npm run model:verify
npm run benchmark
npm audit --audit-level=high
npm run pack:dry-run
git diff --check
git status --short
```

Regular gates must not require OpenRouter credentials. Record the exact command,
platform, exit code, and material results in the release report and
`docs/security/SECURITY_REVIEW.md`. A missing local model can be documented as a
skipped optional gate only when the release does not claim local-model
verification; this development workspace has verified the pinned bundle.

The manual synthetic remote smoke is separate:

```powershell
npm run smoke:openrouter
```

It must send only the hard-coded harmless synthetic query. An HTTP failure is a
failed/unvalidated remote gate, not evidence of fallback correctness or model
dimension. The current development attempt returned HTTP 403.

## Package inspection

`package.json` uses a `files` allowlist. Inspect the complete output of:

```powershell
npm pack --dry-run
```

The tarball may contain compiled `dist`, README, license, third-party notices,
and the placeholder `.env.example`. It must not contain `.env`, source indexes,
models, caches, logs, private benchmark corpora, research clones, TypeScript
source, tests, or editor state. Check executable bin entries on Windows and one
POSIX runner after extraction.

`dist` intentionally includes JavaScript source maps plus declaration files and
declaration maps for diagnostics and typed consumers. Raw TypeScript source is
not in the package allowlist; recheck map contents before publication so they do
not embed private build paths or source text unexpectedly.

## Version and commits

Use SemVer and Conventional Commits. Update the version only after gates pass.
Before every commit, run at minimum:

```powershell
npm run check:secrets
npm run typecheck
npm test
```

Do not force-add ignored files, rewrite existing user history, squash, or force
push without explicit authorization.

## GitHub publication

Default a new repository to private because the software processes source code.
When GitHub CLI is installed and authenticated:

```powershell
gh auth status
gh repo create codex-code-search-mcp --private --source=. --remote=origin --push
```

Verify current CLI syntax before execution. If `origin` already exists, inspect
it, fetch safely, check divergence, and push without force. Authentication must
use the browser/device flow; never request or print a personal access token.

## npm publication

Publishing is intentionally outside the initial task unless separately
authorized. Before a future publish, remove `private: true` in a reviewed
release commit, verify package ownership/name, enable provenance/2FA as
appropriate, re-run every gate, and inspect the final tarball. Never use an npm
token from chat or a committed file.

## Rollback

For a bad package release, deprecate the affected version and publish a fixed
SemVer version; do not mutate an already published tarball. For an index-format
defect, fail closed, preserve source, and rebuild derived indexes with a fixed
schema. For suspected disclosure, follow the incident response steps in
[SECURITY.md](SECURITY.md) and the threat model.

## Current evidence limitations

As of 2026-08-21, local MiniLM integrity/offline inference, the Windows-specific
suite, and the synthetic 14-query retrieval benchmark completed; exact metrics,
including nDCG@10 and reproducibility fingerprints, are retained in
`docs/benchmarks/latest.json`. The remote embedding smoke returned HTTP 403 and
the reranker was not live-tested. No release may represent those remote gates
as passed.
