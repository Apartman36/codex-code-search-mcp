# Security Guide

`codex-code-search-mcp` treats repositories, Git history, provider responses,
index files, and model caches as untrusted data. The detailed adversary model is
in [security/THREAT_MODEL.md](security/THREAT_MODEL.md); the release evidence is
tracked in [security/SECURITY_REVIEW.md](security/SECURITY_REVIEW.md).

## Security boundaries

- The server is a local stdio child process. Standard output belongs only to MCP
  JSON-RPC; diagnostics use standard error.
- File reads are limited to canonical paths under an indexed codebase root.
  Traversal, prefix-collision, drive-relative, device, alternate-data-stream,
  and symlink escape cases fail closed.
- Repository text is returned as bounded, labeled data. It cannot add tools,
  change configuration, execute commands, or become an MCP protocol frame.
- Git is invoked without a shell, with fixed arguments and bounded, redacted
  output. Repository content is never passed to a package manager or compiler.
- Writers stage an immutable generation and activate it only after validation.
  A failed update preserves the prior active generation.
- Vector tables are isolated by a complete embedding fingerprint. A mismatched
  model, revision, dimension, prefix, normalization rule, or chunker version is
  rejected rather than queried approximately.

## Secrets

Keep credentials only in the ignored `.env` file or in the parent process
environment. The canonical variable is `OPENROUTER_API_KEY`; the lowercase
`openrouter_api_key` alias exists only for backward compatibility. Never place
a key in `.codex/config.toml`, a CLI argument, source, test data, an issue, or a
Git commit.

Run the following before staging a commit:

```powershell
npm run check:secrets
git check-ignore -v .env
git diff --check
```

The secret checker reports redacted findings and filenames, not matched values.
Detection is defense in depth: it cannot prove a repository contains no secret.

## Remote-provider safety

Remote use is two-gate opt-in: the global source-transmission policy and the
individual operation must both allow it; default deny at either gate wins.
Embedding transmits queries and selected source chunks, while reranking
transmits a query and selected candidate chunks. The configured free NVIDIA
route warns that request data is collected, so it is inappropriate for
confidential, personal, or secret-bearing code. The standalone smoke is the
only exception and sends one hard-coded harmless synthetic string.

The client requires a `:free` model suffix, pins provider order to NVIDIA,
disables provider fallbacks, and rejects configuration that requests paid
fallback. OpenRouter can change free endpoint availability; an unavailable or
ineligible route degrades to a matching local index or lexical search instead
of selecting another model. See [PRIVACY.md](PRIVACY.md).

## Local data protection

Indexes contain source-derived text, paths, symbols, snippets, Git metadata,
and optionally vectors. Protect `%LOCALAPPDATA%\codex-code-search-mcp` and its
backups at the same sensitivity as the source repository. The application does
not encrypt indexes at rest or isolate them from another process running as the
same user.

The local model cache is executable input to ONNX Runtime. The download script
pins the revision, artifact names, byte sizes, and SHA-256 digests and publishes
only a verified bundle. Do not replace cached artifacts manually.

## Reporting a vulnerability

Do not include exploit payloads, credentials, private source, or private index
content in a public issue. Report suspected vulnerabilities privately through
GitHub Private Vulnerability Reporting:
`https://github.com/Apartman36/codex-code-search-mcp/security/advisories/new`.
See `.github/SECURITY.md` for response timelines and coordinated disclosure
policy. Include the affected version, impact, minimal redacted reproduction,
and whether remote transmission occurred.

On suspected disclosure, stop the server, rotate the affected credential
outside chat and command arguments, preserve only redacted diagnostics, and
follow the response procedure in the threat model.

## Supported release line

This repository is pre-1.0. Security fixes are supported on the current `main`
branch until a formal release policy is published. No audit or certification is
claimed.
