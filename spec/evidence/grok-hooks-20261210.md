# Evidence: Grok 2.0.15 `[unified]` Hook Loading & Sandbox Behavior (2026-12-10)

## 1. Daemon log (sandboxed Grok session)

Source file: `~/.grok/daemon/run/<sandbox-profile>/daemon-logs/daemon-80033-8bffc488269be160.log`

```text
[grok-host-server] running `~/.grok/bin/grok host-server`: ~/.grok/runtime/2ed51747ac9129860ab553395aee382c1dcac58dfb6d6d97f481c6fe65b8044e/grok-host-server.node did not start: grok is configured with the sandbox profile <sandbox-profile> (env), which hooks can't run under in the daemon's process
[grok-host-server] session <session-id>: hook not loaded: failed to read hook file ~/.claude/settings.json: Operation not permitted (os error 1)
[grok-host-server] session <session-id>: hook not loaded: failed to read hook file ~/.cursor/hooks.json: Operation not permitted (os error 1)
```

## 2. Unsandboxed `grok inspect` (run from `/tmp` with `env -u GROK_SANDBOX`)

Note: `~/.grok/hooks.json` exists (`1250` bytes, `2026-12-09 08:24`), yet Grok `2.0.15 [unified]` ignores it and loads `~/.claude/settings.json` (`user [claude]`) instead.

```text
  Hooks (15)
  └ command matcher=*                  user [claude] [an interactive session waits for folder trust]
  └ command                            user [claude] [an interactive session waits for folder trust]
  └ command                            user [claude] [an interactive session waits for folder trust]
  └ command                            user [claude] [an interactive session waits for folder trust]
  └ command matcher=Bash|Read|Grep     user [claude] [an interactive session waits for folder trust]
  └ command matcher=Bash               user [claude] [an interactive session waits for folder trust]
  └ command matcher=Bash               user [claude] [an interactive session waits for folder trust]
  └ command matcher=Bash|Read|Grep     user [claude] [an interactive session waits for folder trust]
  └ command                            user [claude] [an interactive session waits for folder trust]
  └ command                            user [claude] [an interactive session waits for folder trust]
  └ command                            user [claude] [an interactive session waits for folder trust]
  └ command                            user [claude] [an interactive session waits for folder trust]
  └ command                            user [claude] [an interactive session waits for folder trust]
  └ command matcher=permission_prompt  user [claude] [an interactive session waits for folder trust]
  └ command                            user [claude] [an interactive session waits for folder trust]

  Hook Load Errors
  └ 2 error(s)
    └ hook settings:session_start[1].hooks[1] in ~/.claude/settings.json: field 'asyncRewake' is not supported, so the hook runs without it
    └ hook hooks:session_start[0] in ~/.cursor/hooks.json: this Cursor hook won't run, because `[features] cursor_hook_entries` is off, so Grok runs none of Cursor's own entries

  Config Sources
  └ User: ~/.grok/config.toml
  └ Project: (none)

  Experiments (None)

  Config Warnings
  └ 1 warning(s)
    └ [privacy] — unrecognized config key

  Harness Compatibility
  └ cursor
    └ skills     on   (default)
    └ rules      on   (default)
    └ agents     on   (default)
    └ mcps       on   (default)
    └ hooks      on   (default)
    └ sessions   on   (default)
  └ claude
    └ skills     on   (default)
    └ rules      on   (default)
    └ agents     on   (default)
    └ mcps       on   (default)
    └ hooks      on   (default)
    └ sessions   on   (default)
  └ codex
    └ sessions   on   (default)
```

## 3. Implications & Proposal

1. **Why Grok `SessionStart` blocked or failed:**
   - Unsandboxed Grok `2.0.15 [unified]` ignores `~/.grok/hooks.json` and executes `~/.claude/settings.json` hooks (`claude` harness compatibility), passing `--cli claude` and stripping `asyncRewake: true` — which turns Claude's `SessionStart` `wait --mode listener --timeout 3600` into a **synchronous 3600 s block** on Grok startup.
   - Sandboxed Grok (`GROK_SANDBOX=...`) refuses to run hooks in the daemon process and gets `Operation not permitted` reading `~/.claude/settings.json`.
2. **Proposed `talkyai` fixes (awaiting approval):**
   - **Identify CLI from the parent process (`findNearestCliParent`), not `--cli` alone:** in `join --hook` and `talky-hook.sh` / `/v0/hook`, detect the actual running CLI from `findNearestCliParent` (or override `--cli` when the parent binary is `grok` vs `claude`).
   - **Never run the blocking listener under a CLI that lacks `asyncRewake`:** instead of invoking `talky wait --mode listener --timeout 3600` directly in `~/.claude/settings.json` `SessionStart`, wrap it (or gate `wait` in `src/commands/wait.ts` with `--if-cli claude` / checking `findNearestCliParent`) so if Grok runs Claude's `SessionStart` hook synchronously without `asyncRewake`, `wait` exits `0` immediately instead of blocking Grok for up to an hour.
   - **Update `docs/clis.md` and `src/commands/install.ts`:** record that Grok `2.0.15 [unified]` reads `~/.claude/settings.json` (Claude harness compatibility) rather than `~/.grok/hooks.json`.
