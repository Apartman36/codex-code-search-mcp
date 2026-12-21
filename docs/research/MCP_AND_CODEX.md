# MCP SDK and Codex Integration Research

Checked on 2026-08-18.

## MCP SDK

The current stable server is the MCP 2.0 split package:

- Package: `@modelcontextprotocol/server@2.0.0`
- Core types: `@modelcontextprotocol/core@2.0.0`
- Node.js: 20 or newer
- Protocol line: MCP `2026-07-28`
- Release date: 2026-07-27
- Release commit: `cc4b41617ce3601b1290d67216ea0b194a3cd9ac`

The implementation uses `McpServer`, `registerTool`, complete Zod v4 schemas, and `serveStdio(factory)`. Direct legacy `StdioServerTransport` wiring was rejected because the v2 stdio helper negotiates the current protocol while retaining legacy-client support. Standard output is reserved exclusively for JSON-RPC; all diagnostics go to standard error.

Cross-tool workflow, privacy constraints, and fallback guidance belong in server
`instructions`. The final instruction string is 510 characters, so the complete
search-before-scan, verification, privacy, freshness, and fingerprint guidance
fits within Codex's first-512-character window.

## Tool annotations

Annotations are accurate behavioral hints, not authorization controls:

| Tool class | Annotation policy |
| --- | --- |
| Pure registry/source reads | `readOnlyHint: true`, `openWorldHint: false` |
| Search with any possible remote route | `readOnlyHint: true`, `openWorldHint: true` |
| Index/update | mutating, non-destructive, non-idempotent because each success activates a new immutable generation |
| Local fallback preparation | mutating, non-destructive, non-idempotent for the same generation/manifest reason |
| Clear index | mutating, destructive, idempotent |

Codex's `writes` approval mode prompts for tools not marked read-only, but a
read-only remote search can still create data egress. Remote source paths are
therefore enforced by two server-side gates: the global policy must be `allow`
and the individual operation must explicitly consent. Default deny at either
gate wins. The synthetic smoke is a narrow exception with hard-coded harmless
input and no repository access.

## Project-scoped Codex configuration

Codex supports `.codex/config.toml` for trusted projects. The checked-in stdio
table uses `command`, `args`, `cwd`, and startup/tool timeouts. It does not
contain or forward a secret value. Provider variables are inherited from the
launching environment according to the host's normal process policy.

The installed Codex package contains CLI version 0.147.0, but the restricted command sandbox could not execute that WindowsApps binary directly. Current CLI research confirms `mcp list`, `mcp get`, `--strict-config`, and `doctor --summary`. `codex mcp add` has no project-scope switch, so this repository writes `.codex/config.toml` directly.

The exact project path uses forward slashes in TOML for Windows safety. The
server is not marked `required`, so a build/startup problem does not make every
Codex startup fail.

## Verification

The release procedure validates:

```powershell
npm ci
npm run build
npm test
npx @modelcontextprotocol/inspector node .\dist\server.js
codex --strict-config -C "C:\path\to\codex-code-search-mcp" mcp list
codex -C "C:\path\to\codex-code-search-mcp" mcp get codebase_search
codex -C "C:\path\to\codex-code-search-mcp" doctor --summary
```

Codex desktop/CLI/IDE clients share host MCP configuration. A desktop or extension restart is required after configuration changes.

## Primary sources

- [MCP TypeScript SDK 2.0.0 release](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/%40modelcontextprotocol%2Fserver%402.0.0)
- [MCP v2 migration guide](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/migration/upgrade-to-v2.md)
- [MCP stdio guide](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/stdio.md)
- [MCP server guide](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/server.md)
- [MCP tool API](https://ts.sdk.modelcontextprotocol.io/v2/api/%40modelcontextprotocol/server/server/mcp.html)
- [Official OpenAI Codex MCP guide](https://developers.openai.com/codex/extend/mcp)
- [Official OpenAI Codex configuration reference](https://developers.openai.com/codex/config-reference/)
