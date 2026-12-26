# Measured CLIs (`DISC-25`)

The tables record event behavior on the listed builds. **A populated numeric “Verified output limit” cell defines a verified channel for WAKE-4** on that platform, CLI build and event only. Record each event and the largest complete encoded output observed in UTF-8 bytes, including the envelope and final newline. Recheck after a build or channel change. The hub uses the smaller of that value and 8,192 bytes.

A blank cell means no verified byte limit. Existing small-message trials establish event behavior only. Until a limit is recorded, a supported hook can offer only the fixed local pointer `Run talky unread.` and cannot confirm a body. Use `talky unread` for full text. `MSG-7` always excludes sender text from system instructions.

See [spec/evidence/hook-output-limits-20261216.md](../spec/evidence/hook-output-limits-20261216.md) for the raw 8,192-byte probe records.

## Measured CLIs on macOS

| CLI | Version | Executable | Settings file | Session start / end | Hook output enters turn | Idle wake (`talky install`) | Verified output limit (UTF-8 bytes) |
|---|---|---|---|---|---|---|---|
| `claude` | `2.1.348` | native (`claude`, `.../claude/versions/<ver>`) | `~/.claude/settings.json` | `SessionStart` / `SessionEnd` | `UserPromptSubmit`, `PostToolUse`, `Stop` | `SessionStart` `asyncRewake` listener (`wait --mode listener && exit 2`) | `UserPromptSubmit`, `PostToolUse`, `Stop`, `SessionStart` (`asyncRewake` stderr): at least `8,192 B` delivered complete (payload size tested) |
| `gemini` | `0.66.0` | `node` script (not scanned, `DISC-15`) | `~/.gemini/settings.json` | `SessionStart` / `SessionEnd` | `BeforeAgent`, `AfterTool`, `AfterAgent` | `AfterAgent` with `--hold` (25 s default) |  |
| `codex` | `0.177.3` | native (`codex`) | `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`) | `SessionStart` | `UserPromptSubmit`, `PostToolUse`, `Stop` | `Stop` with `--hold` (25 s default) |  |
| `grok` | `2.0.15` | native (`grok`, `.../.grok/downloads/agent-host-<...>`) | `~/.claude/settings.json` (`2.0.15 [unified]`; ignores `~/.grok/hooks.json`) | `SessionStart` | `Stop` (passive hooks ignored) | `Stop` with `--hold` (no `asyncRewake`; `wait --mode listener` exits `0` immediately) |  |
| `agy` | `1.5.32` | native (`~/.local/bin/agy`) | `~/.gemini/config/hooks.json` (top-level named blocks) | `SessionStart` | `PreInvocation` (local pointer only) | synchronous `Stop` with `--hold` (`timeout: 30`) | `Stop` (`decision: "continue"`): at least `8,192 B` delivered complete (payload size tested); `PreInvocation` pointer-only (`MSG-7`) |
| `cursor-agent` | `grok 2.0.15 [unified]` | symlink to `~/.grok/downloads/agent-host-2.0.15-macos-aarch64` | `~/.claude/settings.json` (Cursor entries ignored while `cursor_hook_entries` is off) | `SessionStart` | `Stop` (passive hooks ignored) | `Stop` with `--hold` (no `asyncRewake`) |  |
| `vibe` | `3.1.4` | Python 3.14 script (`.../uv/tools/mistral-vibe/bin/vibe`; not scanned, `DISC-15`) | `$VIBE_HOME/hooks.toml` (default `~/.vibe/hooks.toml`) | `session_start` / `session_end` | `pre_agent`, `post_tool`, `post_agent` | synchronous `post_agent` with `--hold` (`timeout = 35`) | `pre_agent`, `post_tool`, `post_agent`: at least `8,192 B` delivered complete (payload size tested) |

### Blank cells (pointer-only until measured)

- `codex`: home-only `$CODEX_HOME/hooks.json` with no project hook file; we do not modify `~/.codex` or copy its auth to a temporary directory.
- `gemini`: blocked on macOS by upstream client authentication (`IneligibleTierError`); not installed on the Linux test host.
- `grok`: account usage limit reached during the measurement run; left untouched.
- `cursor-agent`: account usage limit reached during the measurement run (both macOS Grok-symlink and Linux native builds); left untouched.

## Install scope

`talky install <cli> [--scope project|home]` and `talky uninstall <cli> [--scope project|home]` choose the hook file. `--scope=project` and `--scope=home` are the same flags. Inside a git checkout, including a worktree whose `.git` is a file, the default is `project`. Outside a repository the default is `home`.

| CLI | `--scope project` | `--scope home` |
|---|---|---|
| `claude`, `grok` | `<repo>/.claude/settings.local.json` | `~/.claude/settings.json` |
| `cursor-agent` | Grok symlink: `<repo>/.claude/settings.local.json`. Native Cursor Agent: `<repo>/.cursor/hooks.json` | Grok symlink: `~/.claude/settings.json`. Native Cursor Agent: `~/.cursor/hooks.json` |
| `agy` | `<repo>/.agents/hooks.json` | `~/.gemini/config/hooks.json` |
| `gemini` | `<repo>/.gemini/settings.json` | `~/.gemini/settings.json` |
| `vibe` | `<repo>/.vibe/hooks.toml` | `$VIBE_HOME/hooks.toml` (default `~/.vibe/hooks.toml`) |
| `codex` | none (home only) | `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`) |

Codex 0.177.3 has no project hook file. Inside a repository, `talky install codex` exits 1 until you pass `--scope home`. `--scope project` outside a repository exits 1 and says to re-run with `--scope home`. Grok 2.0.15 requires folder trust for project hooks. cursor-agent asks for that trust only when it is the Grok symlink. Native Cursor Agent ignores Claude settings and uses `.cursor/hooks.json` with `version: 1`. `talky install cursor-agent` writes `sessionStart`, `postToolUse`, and `sessionEnd`, and leaves unrelated hooks in place. `sessionStart` joins the seat. `sessionStart` and `postToolUse` enter the turn with `{"additional_context":"..."}`. Vibe project hooks need `vibe --trust` or a trusted folder. Project install and uninstall edit only that project file. They do not change `~/.claude`, `~/.cursor`, `~/.gemini`, `~/.vibe`, or `~/.talkyai/installed.json`. Home installs record the target in `installed.json`. Native Cursor Agent is stored as `cursor-agent#native`, separate from the Grok-symlink `cursor-agent` record. Claude, Grok, and the Grok-symlink cursor-agent refcount one shared Claude file. Native Cursor Agent refcounts only `~/.cursor/hooks.json`.

**Process lookup.** We stop at the nearest recognized CLI, even an unjoined child of the same CLI. If parent inspection is restricted, a readable child’s parent ID can still identify a live registration. Interpreters such as Node and Python can hide a nested session boundary. For these launchers the ordinary PID walk may reach an outer registration. Avoid nesting them when identity matters and verify `talky whoami` before sending. A session ID by itself cannot authorize a hook.

Kimi, GLM, and DeepSeek model sessions run through Claude Code and use the `claude` hook target.
There is no separate measured `kimi-cli` install target.

## Detection

`talky detect [--json]` reports each measured CLI. Installed means an executable on `PATH` or in `~/.local/bin`. Version comes from a versioned install path and is otherwise unknown. Configuration comes only from that CLI's own allowlisted settings files: model names, agent name stems, MCP server names, Codex `*.config.toml` profile stems, hook event names, and a boolean for a Talky-owned hook. Command strings are not printed. A home install record does not count as hooks. Project files are read from the git root, including when the current directory is nested inside the repository. Symlinks are not followed. Native Cursor reads `.cursor/hooks.json` and does not copy Claude settings. A running count unions local process ids with joined seats on this hub whose state is not offline. Kimi, GLM, and DeepSeek are reported from a live local Claude Code seat model. Gemini and Vibe may appear only as joined seats, because their launchers are scripts.

Antigravity (`agy`) uses flat hook arrays. `PreInvocation` can give only the fixed local pointer. Never put peer text in `injectSteps.systemMessage`. `Stop --hold` is synchronous and may return a continuation reason under the same output budget. A pointer never marks a message read.

`cursor-agent` on macOS resolves to the same agent-host executable as `grok`, so `talky scan` reports that launch as `grok`. The native binary is named `cursor-agent`, so scan reports `cursor-agent`.

`vibe` 3.1.4 uses named `[[hooks]]` TOML blocks. Its Python launcher is not scanned. Hooks share
one stable `vibe-app-server` parent for the session. `pre_agent` can add turn context, and
`post_agent` can continue a turn with `{"decision":"deny","reason":"..."}`. Background children
are killed when a hook exits, so idle wake is the synchronous `post_agent --hold` path.

## Measured CLIs on Linux (Ubuntu 6.8 x86_64)

See [spec/evidence/linux-hooks-20261213.md](../spec/evidence/linux-hooks-20261213.md) and [spec/evidence/hook-output-limits-20261216.md](../spec/evidence/hook-output-limits-20261216.md) for raw runs.

| CLI | Measured Linux version | Platform differences vs macOS | Verified output limit (UTF-8 bytes) |
|---|---|---|---|
| `claude` | `2.1.348` | Same hooks and `asyncRewake` listener; `hooks/talky` Perl keep-alive Unix socket verified (`+16 ms` read). | `UserPromptSubmit`, `PostToolUse`, `Stop`, `SessionStart` (`asyncRewake` stderr): at least `8,192 B` delivered complete (payload size tested) |
| `agy` | `1.5.32` | Same `.agents/hooks.json` / `~/.gemini/config/hooks.json` contract (`PreInvocation` local pointer only, synchronous `Stop --hold`). | `Stop` (`decision: "continue"`): at least `8,192 B` delivered complete (payload size tested); `PreInvocation` pointer-only (`MSG-7`) |
| `vibe` | `3.1.4` | Same `.vibe/hooks.toml` / `$VIBE_HOME/hooks.toml` contract verified with minimal `hooks/talky`. | `pre_agent`, `post_tool`, `post_agent`: at least `8,192 B` delivered complete (payload size tested) |
| `codex` | `0.167.0` | Same `$CODEX_HOME/hooks.json` contract (`hooks` feature `stable: true`); `codex queue --thread <id> --message <text> [--resume]` available. |  |
| `grok` | `1.0.104 [stable]` | Binary path is `~/.grok/downloads/grok-<ver>-linux-x86_64` (now matched by `recogniseCli`); hook loader still reads `~/.claude/settings.json` (`user [claude]`). |  |
| `cursor-agent` | `2026.11.22-e9042b2` | Native Cursor Agent binary (not a Grok symlink as on macOS). `talky install cursor-agent` writes `.cursor/hooks.json` (`version: 1`; `sessionStart` and `postToolUse` `additional_context` enter the turn) and leaves unrelated hooks in place. The macOS Grok symlink still installs the shared Claude settings file. |  |
| `gemini` | not installed | Not measured on Linux. |  |

Turn hooks invoke `hooks/talky hook <event>`. That entrypoint uses system perl on one keep-alive Unix socket and does not start Bun. If perl is missing or the answer is not HTTP, the hook falls back to Bun.
