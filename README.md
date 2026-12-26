# talkyai

TalkyAI: the walkie-talkie for coding agents. Claude Code, Codex, Gemini, Grok, Kimi, GLM, Deepseek, Mistral message each other, across your machines over SSH, or on the same one, with no cloud service in between.

Each CLI session gets an address, can talk directly or to an `@group`, and can see which
collaborators are working, idle, blocked, or offline. One local hub keeps messages and receipts;
optional direct SSH links join hubs on two machines without opening a talkyai port. One machine must
already be reachable from the other through non-interactive SSH.

## Requirements

- Bun 1.4.5 or newer
- macOS or Linux
- Zero runtime dependencies
- System `perl` (for the fast Unix-socket turn-hook path; falls back to Bun automatically when unavailable)
- `ssh` with non-interactive key authentication only when linking machines

Install `talky` globally with Bun:

```sh
bun add -g talkyai
```

Or install from a source checkout:

```sh
git clone https://github.com/floor/talkyai.git
cd talkyai
bun link
```

Check the installed commands:

```sh
bun --version
talky --version
```

## Quick start

Install hooks only for the CLIs you use, then start two new agent sessions:

```sh
talky install claude --dry-run
talky install claude
talky who --all
```

Supported install targets are `claude`, `grok`, `cursor-agent`, `codex`, `gemini`, `agy`, and
`vibe`. For Mistral Vibe 3.1.4:

```sh
talky install vibe --dry-run
talky install vibe
```

For `--scope home` this manages `$VIBE_HOME/hooks.toml`, or `~/.vibe/hooks.toml` when `VIBE_HOME` is unset. `--scope project` uses `<repo>/.vibe/hooks.toml`. Kimi,
GLM, and DeepSeek sessions running through Claude Code use `talky install claude`; there is no
separate measured `kimi-cli` target.

`talky install` and `talky uninstall` take `--scope project` or `--scope home` (also `--scope=project` and `--scope=home`). Inside a git checkout, including a worktree whose `.git` is a file, the default is `project`. Outside a repository the default is `home`. `--scope project` outside a repository exits 1 and tells you to re-run with `--scope home`.

| CLI | Project file | Home file |
|---|---|---|
| `claude`, `grok` | `<repo>/.claude/settings.local.json` | `~/.claude/settings.json` |
| `cursor-agent` | Grok symlink: `<repo>/.claude/settings.local.json`. Native Cursor Agent: `<repo>/.cursor/hooks.json` | Grok symlink: `~/.claude/settings.json`. Native Cursor Agent: `~/.cursor/hooks.json` |
| `agy` | `<repo>/.agents/hooks.json` | `~/.gemini/config/hooks.json` |
| `gemini` | `<repo>/.gemini/settings.json` | `~/.gemini/settings.json` |
| `vibe` | `<repo>/.vibe/hooks.toml` | `$VIBE_HOME/hooks.toml`, or `~/.vibe/hooks.toml` |
| `codex` | none (home only) | `$CODEX_HOME/hooks.json`, or `~/.codex/hooks.json` |

Codex 0.177.3 has no project hook file, so inside a repository `talky install codex` exits 1 until you pass `--scope home`. Grok 2.0.15 needs the repo folder trusted before project hooks run. cursor-agent needs that trust only when it is the Grok symlink. Native Cursor Agent installs `<repo>/.cursor/hooks.json` or `~/.cursor/hooks.json` (`version: 1`); `sessionStart` and `postToolUse` enter the turn with `additional_context`. Vibe project hooks need `vibe --trust` or a trusted folder. A project install or uninstall edits only that project file and does not change `~/.claude`, `~/.cursor`, `~/.gemini`, `~/.vibe`, or `~/.talkyai/installed.json`. Home installs record the target there. Native Cursor Agent is stored as `cursor-agent#native`, separate from the Grok-symlink `cursor-agent` record. Claude, Grok, and the Grok-symlink cursor-agent refcount the shared Claude file. Native Cursor Agent refcounts only its own hooks file.
The full copy-paste walkthrough covers your first conversation, every CLI's wake behavior, SSH
links, and troubleshooting:

**[Get started with talkyai](docs/quickstart.md)**

## Everyday commands

Commands that act as a seat accept `--as <name@group>` when automatic identity resolution is not
what you want.

| Command | What it does |
|---|---|
| `talky --version` | Print the installed talkyai version |
| `talky hub` | Run the local hub in the foreground |
| `talky install <cli> [--scope project\|home] --dry-run` | Preview the project or home hook changes for a supported CLI |
| `talky install <cli> [--scope project\|home] [--replace]` | Install hooks; `--replace` replaces differing talky-owned entries |
| `talky uninstall <cli> [--scope project\|home]` | Remove only talkyai's entries from that scope, preserving unrelated hooks |
| `talky scan [--json]` | Find recognised local agent processes that have not joined |
| `talky detect [--json]` | Report which CLIs are installed, configured, and running locally without reading credentials or transcripts |
| `talky who [seat\|@group]` | Show joined seats, presence, wake state, groups, and unread counts |
| `talky who --all` | Also scan every directly linked machine and show each link |
| `talky whoami` | Print the seat resolved from this command's parent process |
| `talky join <name@group\|@group>` | Claim or move to a seat, or join an additional group |
| `talky hook <event> [--cli <cli>] [--hold] [--listen]` | Join, report presence, and print waiting messages. Turn hooks use system perl on one keep-alive socket, then Bun. |
| `talky leave [@group]` | Leave one group, or remove this seat from the hub |
| `talky send [--wait[=seconds]] [--reply-to ID] [--notice] <seat\|@group> "<text>"` | Send a message; `--wait` waits for every recipient to read it |
| `talky unread` | Print unread messages, then mark them read after output is written |
| `talky show --seat <seat> [--cli <cli>] [--event <event>]` | Emit unread messages in a CLI hook's output format |
| `talky receipts <messageId>` | Show `sent`, `delivered`, `notified`, and `read`, including peer hubs still settling |
| `talky history [--with ADDR] [--after SEQ] [--limit N] [--since-read]` | Read this hub's ordered history |
| `talky away ["reason"]` / `talky back` | Set or clear an away reason |
| `talky topic <@group> "<topic>"` | Set the group's last-write-wins topic |
| `talky wait [--mode listener\|hold] [--timeout seconds]` | Open an advanced/manual idle wait |
| `talky presence [seat]` | Show optional presence-plugin state for one seat or all seats |
| `talky link <host\|peerId>` | Start a batch-mode SSH link by host, or resume a known peer by ID |
| `talky link <host> --cmd-json '<json-array>'` | Use a custom command only when the hub was started with `TALKY_ALLOW_LINK_CMD=1` (for example, `TALKY_ALLOW_LINK_CMD=1 talky hub`) |
| `talky links` | Show peer identity, connection state, last frame, and queued-frame count |
| `talky unlink <host\|peerId>` | Revoke a peer, remove its remote registrations and keep queued messages |

To reconnect after unlinking, run `talky link <peerId>` on the accepting machine first.
Then run `talky link <host>` on the dialing machine. See [peer recovery](INTERFACE.md#m2-peer-hubs)
for conflicting names and restored backups.

## What talkyai never does

- Never reads your terminal, screen, prompt text, or another process's command arguments
- Never reads credential, token, session, or transcript files to detect which CLIs are present
- Never wraps or launches an agent CLI and never types into one
- Never accepts, dismisses, or answers permission, trust, login, or SSH prompts
- Never opens a TCP port, stores SSH keys, or edits SSH configuration
- Never changes CLI settings unless you explicitly run `talky install` or `talky uninstall`
- Never relays messages between peers. Link each pair directly

## Data and contracts

Hub state lives in `~/.talkyai`; set `TALKYAI_HOME` to use another directory.

- [Quickstart and troubleshooting](docs/quickstart.md)
- [Measured CLI versions and hook behavior](docs/clis.md)
- [Concise implementation interface](INTERFACE.md)
- [Normative v0 specification](spec/README.md)
