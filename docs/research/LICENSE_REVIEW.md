# License Review

Evidence date: 2026-08-18. This is an engineering license inventory, not legal advice.

## Reference repositories

| Repository | Finding | Reuse policy |
| --- | --- | --- |
| `zilliztech/claude-context` | MIT license file present at studied commit | Concepts only; selective copying would require preserving MIT notice |
| `teknologika/mcp-codebase-search` | `package.json` declares MIT, but no license file exists while README refers to one | Concepts only; no source copied |
| `mhalder/qdrant-mcp-server` | MIT license file present | Concepts only; no source copied |
| `adam-hanna/semantic-search-mcp` | MIT license file present | Concepts only; no source copied |
| `modelcontextprotocol/typescript-sdk` | MIT | Used as a dependency; SDK examples informed integration |
| `lancedb/lancedb` | Apache-2.0 | Used as a dependency |

The implementation is original. No reference repository source, tests, snapshots, or documentation passages are copied. Architectural acknowledgement is still provided in `THIRD_PARTY_NOTICES.md`.

## Runtime packages and artifacts

- MCP, Zod, web-tree-sitter, VS Code Tree-sitter WASM, ignore, Chokidar, Commander, and most tooling are MIT-licensed.
- LanceDB and Transformers.js are Apache-2.0.
- `minimatch` uses the Blue Oak Model License 1.0.0.
- `proper-lockfile` is MIT.
- The VS Code WASM package carries its own license and component manifest; packaged upstream notices remain intact in `node_modules` and npm dependency metadata.
- `Xenova/all-MiniLM-L6-v2` is Apache-2.0 and is downloaded to a user cache, never redistributed in this npm package.
- Remote NVIDIA models are accessed through an API and are not redistributed.

Before release, `npm pack --dry-run` and the dependency license inventory must confirm that no model, research clone, index, secret, or private benchmark corpus is included.

## Project license

The project uses the MIT License. This permits broad use while remaining compatible with the selected dependency licenses. Apache-2.0 dependency notices and license terms remain attributable through package metadata and this notice file.
