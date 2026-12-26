# Evidence: Linux CLI hooks and runtime verification (2026-12-13)

Measured on Linux (`Ubuntu 6.8.0-151-generic x86_64`), Perl `5.38.2`, Bun `1.4.5`. Every run used isolated `/tmp/talky-lin-*` directories and isolated `TALKYAI_HOME`; `~/.claude`, `.codex`, `.gemini`, `.cursor`, `.grok`, and `.vibe` were never modified.

## Runtime & Perl Unix-socket fast path (`hooks/talky`)

- `hooks/talky` Perl keep-alive Unix socket (`pack("S!Z108", 1, $path)` on Linux `x86_64`) delivered `"linux-perl-hook-ok"` via `PostToolUse` and posted `/v0/hook/shown` with `Talky-Through` + `Talky-Epoch`:
  - `sent=2026-12-13T10:07:50.642Z  delivered=2026-12-13T10:07:50.642Z  read=2026-12-13T10:07:50.658Z` (`+16 ms`).
- Non-interactive SSH peer check: `ssh -o BatchMode=yes -- remote-linux talky peer </dev/null` and minimal-PATH `env -i HOME="$HOME" PATH=/usr/bin:/bin ~/.bun/bin/talky peer </dev/null` both emitted `hello` immediately.
- Permanent live-hub link (`macos-host.local` <-> `linux-peer`):
  - `sent=2026-12-13T10:06:41.509Z  delivered=2026-12-13T10:06:41.559Z (+50 ms)  notified=2026-12-13T10:06:41.560Z (+51 ms)  read=2026-12-13T10:06:41.569Z (+60 ms)`.

## Measured CLIs on Linux (Ubuntu 6.8 x86_64)

| CLI | Version | Binary path | Hook file tested | Result |
|---|---|---|---|---|
| `claude` | `2.1.346` | `~/.local/bin/claude` | `<repo>/.claude/settings.local.json` | PASS: `SessionStart` join + `asyncRewake` listener (`notified` +5 ms, `read` +16 ms), `UserPromptSubmit` context injection (`talky: joined as ...`), `SessionEnd` offline. |
| `agy` | `1.5.30` | `~/.local/bin/agy` | `<repo>/.agents/hooks.json` (`talkyai` block) | PASS: `SessionStart`, `PreInvocation` (`injectSteps`) delivered `LIN_AGY_OK` (`delivered` -> `read` +8 ms), `Stop --hold`. Hooks remain strictly synchronous. |
| `vibe` | `3.1.4` | `~/.local/bin/vibe` | `<repo>/.vibe/hooks.toml` (`--trust`) | PASS with minimal `hooks/talky`: `session_start`, `pre_agent` delivered `LIN_VIBE_OK`, `post_agent --hold`, `session_end` offline (`delivered` -> `read` +1.23 s). |
| `grok` | `1.0.104 [stable]` | `~/.grok/downloads/grok-1.0.104-linux-x86_64` | `~/.claude/settings.json` (`grok inspect` in isolated `HOME`) | Hook loader matches macOS `2.0.15` (`user [claude]`, ignores `~/.grok/hooks.json` and `~/.cursor/hooks.json` while `cursor_hook_entries` is off). Discovery fix: `recogniseCli` updated to match `/.grok/downloads/(?:agent-host|grok)-[^/]+$` for Linux `grok-1.0.*` binaries. |
| `cursor-agent` | `2026.11.22-e9042b2` | `~/.local/share/cursor-agent/versions/2026.11.22-e9042b2/cursor-agent` | `<repo>/.cursor/hooks.json` vs `.claude/settings.local.json` | Native Cursor Agent binary (not a symlink to Grok as on macOS). Ignores `.claude/settings.local.json`; loads `.cursor/hooks.json` (`version: 1`) and fires `sessionStart`, `preToolUse`, `afterShellExecution`, `postToolUse`, `sessionEnd`. Both `sessionStart` and `postToolUse` `{"additional_context":"..."}` enter the turn (`CUR_SS_OK`, `CUR_PTU_OK`). |
| `codex` | `0.167.0` | `~/.local/bin/codex` | `$CODEX_HOME/hooks.json` | `hooks` feature is `stable: true`; `talky install codex --scope home` writes valid `$CODEX_HOME/hooks.json`; `codex queue --thread <id> --message <text> [--resume]` is available on both macOS `0.177.3` and Linux `0.167.0`. |
| `gemini` | not installed | — | — | Not installed on the Linux test host. |
