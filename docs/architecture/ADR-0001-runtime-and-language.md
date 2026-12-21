# ADR-0001: Runtime and Language

## Status

Accepted on 2026-08-18.

## Context

The server must run on a normal Windows laptop without WSL, Python, Docker, or globally installed build tools. The official MCP server SDK is TypeScript-first and its current 2.0 release requires Node.js 20 or newer. The target machine has Node.js 22.

## Options considered

- Node.js with TypeScript ESM
- Python with the MCP Python SDK
- A mixed Node/Python process model
- Native Rust executable

## Decision

Use Node.js 22 or newer, TypeScript 6.0.3, ESM, npm, and a committed npm lockfile. Use `@modelcontextprotocol/server@2.0.0` with Zod v4. Compile to ESM JavaScript under `dist/` and expose a cross-platform npm `bin` entry.

## Rationale

This aligns with the installed runtime and current MCP SDK, keeps installation single-process, and avoids a second language toolchain. TypeScript 6.0.3 is the newest release compatible with the selected TypeScript ESLint release; TypeScript 7 is intentionally not used yet.

## Consequences

- Node 20 is insufficient for some chosen current CLI dependencies, so the package declares Node 22.12+.
- Source maps are emitted for local diagnostics but package contents exclude tests and runtime data.
- Production server code may write logs only to stderr.

## Risks

- Native optional dependencies may lag a new Node ABI.
- TypeScript 6 is a short compatibility pin and will require periodic review.

## Rejected alternatives

Python and mixed runtimes add installation and process-management cost without a demonstrated Windows advantage. Rust would increase build/release complexity and would not improve MCP integration enough to justify it.
