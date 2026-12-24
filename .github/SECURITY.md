# Security Policy

## Supported Versions

Only the latest release on `main` receives security fixes and updates:

| Version | Supported |
| ------- | --------- |
| `0.1.x` (`main`) | Yes |
| `< 0.1.0` | No |

## Threat Model and Protections

- **Local-first stdio server:** No network ports are opened. Standard output carries only MCP JSON-RPC frames; redacted structured logs use standard error.
- **Canonical path and symlink containment:** Repository scans and `get_file` reads enforce canonical root containment, reject Windows UNC/device paths, skip symlinks, and verify file identity before and after bounded reads.
- **No-shell Git execution and pre-persistence redaction:** Git resolves a trusted absolute executable outside the indexed repository, disables `core.fsmonitor`, runs with a restricted environment and bounded output, and redacts credentials before persistence.
- **Two-gate remote privacy boundary:** Remote OpenRouter embedding and reranking require both `CODE_SEARCH_REMOTE_SOURCE_TRANSMISSION=allow` and per-operation `allowRemoteSourceTransmission: true`, enforce `:free` NVIDIA-only routing, and reject paid fallback.
- **Supply-chain integrity:** Local MiniLM weights are pinned by revision, filename, byte size, and SHA-256 digest and run strictly offline after download.
- Full architecture, threat model, and review evidence are documented in [`docs/SECURITY.md`](https://github.com/Apartman36/codex-code-search-mcp/blob/main/docs/SECURITY.md) and [`docs/security/THREAT_MODEL.md`](https://github.com/Apartman36/codex-code-search-mcp/blob/main/docs/security/THREAT_MODEL.md).

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately via GitHub Private Vulnerability Reporting rather than opening a public issue:

- **Private Advisory Form:** https://github.com/Apartman36/codex-code-search-mcp/security/advisories/new
- **Published Advisories:** https://github.com/Apartman36/codex-code-search-mcp/security/advisories

When reporting, please include:

- Step-by-step reproduction details or a minimal redacted proof of concept
- Affected component (scanner, chunker, LanceDB store, Git history collector, provider client, watcher, or MCP server)
- Node.js version, operating system, and whether remote transmission occurred
- Never include live credentials, private source code, or unredacted index data

## Response Timeline and Coordinated Disclosure Policy

- **Initial acknowledgement:** within **48 hours** of receipt
- **Triage and severity assessment:** within **5 business days**
- **Coordinated disclosure window:** **90 days** from the initial report, or earlier by mutual agreement once a patch and release are published
- **Remediation:** Confirmed vulnerabilities are patched privately via GitHub Security Advisories, released on GitHub Releases, and credited to the reporter upon request
