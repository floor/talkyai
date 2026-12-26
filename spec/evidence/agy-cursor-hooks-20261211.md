# Evidence: `agy` and `cursor-agent` hooks (2026-12-11)

Measurements used isolated directories made with `mktemp -d "$TMPDIR/<name>.XXXXXX"`; no real user hook configuration was changed.

## `agy`

```console
$ agy --version
1.5.29
```

The installed hook contract was checked in `agy`'s built-in `hooks.md` documentation:

```console
$ rg -n 'top-level key|SessionStart.*Flat|PreInvocation.*Flat|Stop.*Flat|injectSteps|"decision": "continue"|synchronously' ~/.gemini/antigravity-cli/builtin/skills/agy-customizations/docs/hooks.md
15:The `hooks.json` file is a JSON object where each top-level key is a **hook
89:| `SessionStart`   | Once when a new   | N/A (ignored).   | Flat (list of     |
98:| `PreInvocation`  | Before the model  | N/A (ignored).   | Flat (list of     |
104:| `Stop`           | When the          | N/A (ignored).   | Flat (list of     |
302:      "injectSteps": [
312:    *   **`injectSteps`** (array of objects, optional): Steps to inject at
343:    call, a hook that unconditionally returns `injectSteps` injects the same
356:      "injectSteps": [
368:    `PreInvocationHookResult` schema, so an unknown top-level key (for example
372:    *   **`injectSteps`** (array of objects, optional): Steps to inject.
406:      "injectSteps": [],
411:    *   **`injectSteps`** (array, optional): Steps to inject (same supported
459:      "decision": "continue",
486:*   Hooks run synchronously and block the agent loop (no async execution).
```

Result: user hooks live in `~/.gemini/config/hooks.json`, with each named hook as a top-level key. `SessionStart`, `PreInvocation`, and `Stop` use flat handler arrays. `PreInvocation` must emit `{"injectSteps":[...]}`; `Stop` idle wake must synchronously emit `{"decision":"continue","reason":"..."}`. Talky therefore uses a named `"talkyai"` block and a `Stop` handler with `timeout: 30` and `--hold`.

## `cursor-agent`

```console
$ readlink -f "$(which cursor-agent)"
~/.grok/downloads/agent-host-2.0.15-macos-aarch64
$ cursor-agent --version
grok 2.0.15 (f5c6f2a85b5a, public 1.0.106) [unified]
```

An isolated `HOME` contained one valid Claude `Stop` hook in `.claude/settings.json` and one valid Cursor `session_start` hook in `.cursor/hooks.json`. The latter used Cursor's `{ "version": 1, "hooks": { "session_start": [{ "command": "..." }] } }` shape.

```console
$ cd "$TMPDIR/talkyai-cursor-hooks/project"
$ HOME="$TMPDIR/talkyai-cursor-hooks/home" env -u GROK_SANDBOX cursor-agent inspect
  Environment
  └ Version: 2.0.15 [unified]

  Hooks (1)
  └ command  user [claude] [an interactive session waits for folder trust]

  Hook Load Errors
  └ 1 error(s)
    └ hook hooks:session_start[0] in $TMPDIR/talkyai-cursor-hooks/home/.cursor/hooks.json: this Cursor hook won't run, because `[features] cursor_hook_entries` is off, so Grok runs none of Cursor's own entries
```

Result: `cursor-agent` is the unified Grok 2.0.15 binary, loads `~/.claude/settings.json`, and ignores `~/.cursor/hooks.json` while `cursor_hook_entries` is off. It must share Talky's Claude hook spec and use `installed.json` refcounting.

For process discovery, macOS `proc_pidpath` exposes the resolved `~/.grok/downloads/agent-host-2.0.15-macos-aarch64` path. The current `recogniseCli` rule maps that path to `grok`, so `talky scan` cannot distinguish a `cursor-agent` launch and reports it as `grok`.
