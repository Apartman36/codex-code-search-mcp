# Development Environment

Recorded on 2026-08-18 in `C:\path\to\codex-code-search-mcp`.

## Project state

- The directory initially contained only an existing `.env` file.
- Git was initialized with the `main` branch.
- `.env` is ignored by `.gitignore`; its value was never read, printed, or copied.
- Both `OPENROUTER_API_KEY` and the legacy `openrouter_api_key` assignments are present. The implementation will prefer the uppercase form.
- No Git user name or email is configured globally. Commits must wait for an existing user-supplied identity; the project will not invent one.

## Installed tools

| Tool | Finding |
| --- | --- |
| Git | `2.55.0.windows.3` |
| GitHub CLI | Not installed |
| Node.js | `v22.23.2` |
| npm | `12.0.2` |
| Codex CLI | `0.147.0`, read from the installed Codex desktop package; direct sandbox execution of the WindowsApps binary was denied |
| PowerShell | `7.6.4` |
| ripgrep | `15.2.0` |

## Platform

- Microsoft Windows NT 10.0, build 26200
- 64-bit operating system and process
- 8 logical processors visible to the sandbox
- WSL is not required by this project

## Sandbox-specific observations

The workspace is owned by the interactive Windows user while commands run as a restricted sandbox account. Git therefore reports dubious ownership unless commands use the scoped override:

```powershell
git -c safe.directory=/path/to/codex-code-search-mcp <command>
```

No global `safe.directory` exception was added. Hardware queries through CIM/WMI and direct Codex CLI execution were denied by the sandbox; these are environment limitations, not application requirements.
