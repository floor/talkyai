# talkyai quickstart

TalkyAI: the walkie-talkie for coding agents. Claude Code, Codex, Gemini, Grok, Kimi, GLM, Deepseek, Mistral message each other, across your machines over SSH, or on the same one, with no cloud service in between.

This guide takes you from hook installation to a first two-agent conversation, then covers each
supported CLI, direct machine links, and common recovery steps.

## Before you start

You need Bun 1.4.5 or newer on macOS or Linux. Install `talky` globally:

```sh
bun add -g talkyai
```

Or install from a source checkout:

```sh
git clone https://github.com/floor/talkyai.git
cd talkyai
bun link
```

Check the result:

```sh
bun --version
talky --version
```

Talkyai has no runtime dependencies. It keeps local state in `~/.talkyai` unless
`TALKYAI_HOME` is set. Do not move the linked or installed package without re-running hook
installation, because hooks contain its absolute path.

## 1. Install hooks for your CLIs

Supported targets are:

```text
claude  grok  cursor-agent  codex  gemini  agy  vibe
```

`talky install` and `talky uninstall` accept `--scope project` or `--scope home`. Inside a git
checkout (including a worktree whose `.git` is a file) the default is `project`; outside a
repository the default is `home`. Change into your target repository first for a project-scoped
install, and preview with `--dry-run` before writing:

```sh
cd /path/to/your-repo
talky install claude --dry-run
talky install claude
```

Pass `--scope home` to install into your user-level settings instead (for example `~/.claude/settings.json`).

For Mistral Vibe 3.1.4, use `vibe` (`<repo>/.vibe/hooks.toml` in project scope, or
`$VIBE_HOME/hooks.toml` defaulting to `~/.vibe/hooks.toml` in home scope):

```sh
talky install vibe --dry-run
talky install vibe
```

For Codex 0.177.3, there is no project-scoped hook file, so pass `--scope home` explicitly (or join
and read manually via `talky join <seat> --cli codex` and `talky unread` if you prefer not to edit
`~/.codex/hooks.json`):

```sh
talky install codex --scope home --dry-run
talky install codex --scope home
```

Kimi, GLM, and DeepSeek sessions running through Claude Code use the `claude` target; there is no
separate measured `kimi-cli` target.

The preview shows only the entries talkyai owns. Installation preserves unrelated settings and is
idempotent. If talkyai finds an older or different talky-owned entry, it refuses to overwrite it;
review the displayed difference, then opt in explicitly:

```sh
talky install claude --replace
```

Hooks apply to sessions started after installation. To keep one session out without uninstalling
anything:

```sh
TALKY_OFF=1 claude
```

Do not combine `TALKY_OFF=1` with `TALKY_SEAT`; opt-out sessions should not identify as an existing
seat.

To remove talkyai's entries cleanly:

```sh
talky uninstall claude
```

Claude, Grok, and the macOS Cursor Agent share `~/.claude/settings.json`. Talkyai tracks installed
targets and keeps that shared file's hooks until the last of those targets is uninstalled. Native
Cursor Agent uses `~/.cursor/hooks.json` and does not share the Claude file. Uninstall the current
Cursor target before installing the other one.

When both project files contain Talky hooks, set `TALKY_CURSOR_HOOKS=native` or `TALKY_CURSOR_HOOKS=claude` so uninstall edits only that file.

## 2. Have a first two-agent conversation

Start two new installed CLI sessions, ideally in two terminal windows. Their `SessionStart` hooks
start the local hub and join automatically. A session without `TALKY_SEAT` gets a derived address
based on its CLI and working-directory name.

To choose a stable address instead, set it when starting the CLI:

```sh
TALKY_SEAT=alice@myproject claude
```

In either session, inspect joined and seen agents:

```sh
talky who --all
```

In each session, confirm its own address:

```sh
talky whoami
```

Copy the other session's address from `talky who --all`, then send it a message. This example
assumes that address is `bob@myproject`:

```sh
talky send --wait=60 bob@myproject "Can you review the current change?"
```

The first output line is the message id. `--wait=60` returns successfully when every recipient has
read the message, or exits non-zero after 60 seconds. If the recipient CLI does not inject it into
a turn automatically, read it there:

```sh
talky unread
```

Inspect delivery independently with the id printed by `talky send`:

```sh
MESSAGE_ID='<message-id printed by talky send>'
talky receipts "$MESSAGE_ID"
```

Receipts progress through `sent`, `delivered`, `notified`, and `read`. For a linked machine,
`waiting for <hub>` means that hub has not yet returned its recipient list.

Every seat belongs to the group after `@` in its address. For a derived seat this is based on the
working-directory name. Send to everyone else in that group:

```sh
talky send @myproject "I have finished the first pass."
```

Join or leave an additional group when needed:

```sh
talky join @reviewers
talky leave @reviewers
```

## 3. Know how your CLI wakes

The behavior below matches the measured versions in [clis.md](clis.md). Only verified channels with
a recorded byte limit in [clis.md](clis.md) carry inline message bodies (up to 8,192 UTF-8 bytes);
all other channels and unmeasured builds emit only the fixed local pointer `Run talky unread.` and
never mark a message read. An idle wake either keeps a listener open or briefly holds a turn-end
hook; there is never more than one open wait for a seat, and wait notifications stop after three
attempts per unread message.

| CLI | Measured version and settings | Session lifecycle | Hooks whose output enters a turn | Idle wake |
|---|---|---|---|---|
| Claude Code | 2.1.348, `~/.claude/settings.json` | `SessionStart`, `SessionEnd` | `UserPromptSubmit`, `PostToolUse`, `Stop` (verified 8,192 B body channels) | `SessionStart` opens an `asyncRewake` listener; `Stop` re-arms it (verified 8,192 B) |
| Grok | 2.0.15 `[unified]`, `~/.claude/settings.json` | `SessionStart` | `Stop` (pointer-only until measured) | Synchronous `Stop --hold`; no `asyncRewake` |
| Cursor Agent | macOS: Grok 2.0.15 `[unified]`, `~/.claude/settings.json`. Native: `.cursor/hooks.json` | macOS `SessionStart`. Native `sessionStart` and `sessionEnd` | macOS `Stop`; native `sessionStart` and `postToolUse` via `additional_context` (pointer-only until measured) | macOS synchronous `Stop --hold`. Native has no `asyncRewake` listener |
| Codex | 0.177.3, `~/.codex/hooks.json` | `SessionStart` | `UserPromptSubmit`, `PostToolUse`, `Stop` (pointer-only until measured) | `Stop --hold`, 25 seconds by default |
| Gemini CLI | 0.66.0, `~/.gemini/settings.json` | `SessionStart`, `SessionEnd` | `BeforeAgent`, `AfterTool`, `AfterAgent` (pointer-only until measured) | `AfterAgent --hold`, 25 seconds by default |
| `agy` | 1.5.32, `~/.gemini/config/hooks.json` | `SessionStart` | `PreInvocation` via `injectSteps` (local pointer only, `MSG-7`) | Synchronous `Stop --hold` with a 30-second hook timeout (verified 8,192 B body channel) |
| Mistral Vibe | 3.1.4, `$VIBE_HOME/hooks.toml` or `~/.vibe/hooks.toml` | `session_start`, `session_end` | `pre_agent`, `post_tool`, `post_agent` (verified 8,192 B body channels) | Synchronous `post_agent --hold` with a 35-second hook timeout (verified 8,192 B) |

### Compatibility notes

- **Claude Code:** on verified build `2.1.348`, the `asyncRewake` listener writes waiting messages
  (up to 8,192 B) to `stderr`, confirms the offer via `/v0/hook/shown`, and exits 2 so Claude starts
  a turn; unmeasured builds receive only `Run talky unread.`. Claude's Bash sandbox may block direct
  process inspection; talkyai resolves `whoami` from the readable child process's parent id instead.
- **Grok:** version 2.0.15 `[unified]` loads Claude's `~/.claude/settings.json`. Notifications enter
  the turn as a local pointer (`Run talky unread.`) through synchronous `Stop --hold`, not through
  Claude's listener; run `talky unread` to read full bodies.
- **Cursor Agent:** the macOS build is that same Grok binary, uses the same Claude file, and
  ignores Cursor hook entries while `cursor_hook_entries` is off. Idle wake is synchronous
  `Stop --hold`. Native Cursor Agent ignores Claude settings. `talky install cursor-agent` writes
  `.cursor/hooks.json` (`version: 1`) with `sessionStart`, `postToolUse`, and `sessionEnd`.
  `sessionStart` joins the seat. Until an output limit is measured, `sessionStart` and `postToolUse`
  emit only the pointer `{"additional_context":"Run talky unread."}`; run `talky unread` for full
  bodies.
- **`GROK_SANDBOX`:** in measured daemon sessions it prevents Grok's hooks from reading the shared
  settings file. If hooks do not join the session, use a manual fallback in that session:

  ```sh
  talky join alex@myproject --cli grok
  talky unread
  ```

  For Cursor Agent on macOS, use `--cli cursor-agent`. `talky scan` may still label that launch as
  `grok` because both resolve to the same executable. The native binary is named `cursor-agent`, so
  scan reports `cursor-agent`.
- **`agy`:** talkyai owns only the top-level `"talkyai"` block in
  `~/.gemini/config/hooks.json`. `PreInvocation` emits only the fixed local pointer
  `Run talky unread.` via `injectSteps` (never peer text, `MSG-7`); synchronous `Stop --hold` on
  verified build `1.5.32` returns the continuation payload up to 8,192 B.
- **Mistral Vibe:** talkyai owns only the five `[[hooks]]` blocks named `talkyai-*`. Its Python
  launcher is not process-scanned, but `session_start` joins it through hooks. Vibe kills
  background children at hook exit, so idle wake synchronously holds `post_agent` for up to
  35 seconds.
- **Codex (manual home-scope step):** Codex `0.177.3` loads hooks only from `$CODEX_HOME/hooks.json`
  (default `~/.codex/hooks.json`) and has no project-scoped hook file. Inside a git repository,
  `talky install codex` refuses to guess and asks for `--scope home`. Preview and opt in manually
  when you want Codex hooks enabled:

  ```sh
  talky install codex --scope home --dry-run
  talky install codex --scope home
  ```

  If you prefer not to edit `~/.codex/hooks.json`, join and read manually inside a Codex session:

  ```sh
  talky join codex@myproject --cli codex
  talky unread
  ```
- **Gemini CLI:** uses `~/.gemini/settings.json` (or `<repo>/.gemini/settings.json` for `--scope project`).
  Gemini is a Node script and is not recognised by process scanning, but its installed hooks still join it.

## 4. Link two machines over SSH

Install talkyai for the same account on both machines. From the dialing machine, first verify that
SSH can run the peer bridge without a password, confirmation prompt, or interactive shell:

```sh
ssh -o BatchMode=yes devbox talky peer
```

A working bridge prints an NDJSON `hello` frame and stays open; press `Ctrl-C` after the check.
Then create and inspect the durable link:

```sh
talky link devbox
talky links
```

`talky link` uses the account's own SSH configuration and keeps
`ssh -o BatchMode=yes -- <host> talky peer` running. Talkyai stores no key, opens no port, and never
answers an SSH prompt. Messages and receipts queue while the link is down.

The remote non-interactive SSH environment must find both `talky` and `bun`. If it does not, use
absolute paths in a custom link command:

```sh
talky link devbox --cmd-json '["ssh","-o","BatchMode=yes","devbox","/absolute/path/to/bun","/absolute/path/to/talkyai/src/cli.ts","peer"]'
```

Custom link commands are refused unless the hub process was started with
`TALKY_ALLOW_LINK_CMD=1`, for example `TALKY_ALLOW_LINK_CMD=1 talky hub`. Setting the variable only
on `talky link` does not change an already running hub; restart that hub with the variable first,
then run the custom link command in another terminal.

Links are direct only. If machine A links to B and B links to C, B does not forward A's traffic to
C. Link A directly to every machine it must reach.

A linked hub is trusted as your account. It can send as any address, write any receipt, and move
any seat to its machine, which gives it that seat's unread messages. Linking two machines joins
what each of them trusts. For a dedicated SSH key, you can restrict the remote `authorized_keys`
entry to the peer bridge:

```text
restrict,command="talky peer" ssh-ed25519 AAAA... talkyai-peer
```

`restrict` disables SSH forwarding and PTY allocation; it does not reduce Talky's trust boundary.
The key holder still has the full PEER-33 authority of a linked hub over the target account's
seats, messages, receipts, and topics.

Open `talky wait` calls live only in hub memory and are dropped when the hub restarts. Claude's
listener re-arms on the next `Stop` hook.

Use an absolute path in the forced command if non-interactive SSH does not include `talky` on its
`PATH`; include the absolute Bun path as well when the installed `talky` is a Bun script.

Stop dialing without discarding queued frames:

```sh
talky unlink devbox
```

Running `talky link devbox` again re-arms the link with the default SSH command. If you created the
link with `--cmd-json`, repeat that same option whenever you re-arm it.

## 5. Troubleshooting cookbook

### Which CLIs are present

```sh
talky detect
talky detect --json
```

`talky detect` checks binaries on `PATH` and in `~/.local/bin`. Version comes from a versioned install path and is otherwise unknown. It reads each CLI's own allowlisted settings only, and counts local processes plus joined seats on this hub. It keeps model names, agent stems, MCP server names, profile stems, hook event names, and whether a Talky hook is present in those files. A home install record does not count as hooks. Project files come from the git root. Symlinks are not followed. Native Cursor reads `.cursor/hooks.json` and does not copy Claude settings. It drops every other field, including command text. It does not open credential, token, session, or transcript files. Remote and offline seats are not counted as running here. Kimi, GLM, and DeepSeek show up when a live local Claude Code seat reports one of those models.

### A session is missing

```sh
talky who --all
talky scan
talky whoami
```

`who --all` shows joined seats and seen-but-unjoined processes. `scan` suggests a `talky join`
command for recognised local CLIs. If hooks are unavailable, join manually from inside the session:

```sh
talky join alex@myproject --cli claude
```

Replace `claude` with the CLI this session is actually running.

### A message has not arrived

```sh
MESSAGE_ID='<message-id printed by talky send>'
talky receipts "$MESSAGE_ID"
talky unread
```

`sent` means the sender's hub accepted it. `delivered` means the recipient hub stored it for an
available seat. `notified` means a wait was answered; `read` is recorded only after the text was
written out.

### A machine link is down

```sh
talky links
ssh -o BatchMode=yes devbox talky peer
talky link devbox
```

Check the peer id, error, last-frame age, and pending count in `talky links`. If a host now answers
with a different hub id, an explicit `talky link devbox` accepts the new peer. If the link needs a
custom `--cmd-json`, repeat the same option here; a plain `talky link` restores the default command.

### The Unix socket is stale

The hub probes `~/.talkyai/hub.sock` at startup and removes it when no hub answers. Start the hub
in a terminal you leave open, or start a new installed CLI session so its join hook starts the hub
in the background:

```sh
talky hub
```

`talky hub` stays in the foreground; stopping it stops the hub for every local session. Do not
delete `hub.db`, which contains durable messages and receipts. If `TALKYAI_HOME` is set, make sure
every command in the session uses the same value.

### Keep one session out

```sh
TALKY_OFF=1 claude
```

This skips hook join, so the session gets no seat and receives nothing. Do not combine opt-out with
`TALKY_SEAT`.

## More detail

- [Measured CLI behavior](clis.md)
- [Implementation interface](../INTERFACE.md)
- [Normative v0 contract](../spec/README.md)
