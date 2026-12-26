# Evidence: Mistral Vibe hooks (2026-12-11)

The measurements below were made with Mistral Vibe 3.1.4 on Linux 6.8.
Every run used an isolated `/tmp/talky-vibe-meas.*` work directory and `--trust`.
The directory was removed afterward; `~/.vibe` was never read or changed.

## Runtime and discovery

```console
$ vibe --version
vibe 3.1.4
```

The executable was
`~/.local/share/uv/tools/mistral-vibe/bin/vibe`, a Python 3.14 script.
Under DISC-15 it is not process-scanned and instead joins through hooks. Across all
measured events, hooks ran under the same `vibe-app-server` parent process, PID
`3599594`.

## Configuration

Vibe reads `$VIBE_HOME/hooks.toml`, defaulting to `~/.vibe/hooks.toml`. The isolated
file was checked with:

```text
vibe.core.hooks.config.load_hooks_file(..., strict=True)
```

The strict result was `issues: []`. Each handler is a `[[hooks]]` table with a
unique `name`, event `type`, and `command`; `timeout` is in seconds.

## Live event results

| Event | Observed input or output | Result |
|---|---|---|
| `session_start` | stdin included `hook_event_name`, `session_id`, `cwd`, `model: "mistral-large-4-0"`, and `source: "startup"` | Fired once at startup and supplies the fields needed for hook join. |
| `pre_agent` | stdout was `{"hook_specific_output":{"additional_context":"INCLUDE_WORD:VIBE_PRE_AGENT_OK"}}` | The context entered the turn; response text was `OK VIBE_PRE_AGENT_OK`. |
| `post_tool` | Fired as an authorable hook point. | Suitable for showing messages after tool use. |
| `post_agent` | stdout was `{"decision":"deny","reason":"New message arrived: reply ONLY with VIBE_POST_AGENT_WAKE_OK"}` | Vibe continued the turn; response text was `VIBE_POST_AGENT_WAKE_OK`. |
| `session_end` | stdin included `reason: "exit"` | Fired when the session exited. |

The authorable event set observed was `pre_tool`, `post_tool`, `pre_agent`,
`post_agent`, `session_start`, `session_end`, and `notification`.

Vibe kills background children when a hook exits. An idle listener therefore
cannot outlive a passive hook. Talkyai's idle-wake integration must synchronously
hold `post_agent`, using `--hold` with `timeout = 35`, and return the continuation
payload from that hook.
