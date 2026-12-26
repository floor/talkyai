# Hook Output Limit Measurements (2026-12-16)

Measured on macOS (`darwin arm64`) and Linux (`Ubuntu 6.8.0-151-generic x86_64`) on 2026-12-16 to populate the “Verified output limit (UTF-8 bytes)” column in [docs/clis.md](../../docs/clis.md) under `WAKE-4`.

## Method

- Every run used an isolated temporary git repository (`mktemp -d`) with project-scoped hook files only; `~/.claude`, `~/.codex`, `~/.gemini`, `~/.cursor`, `~/.grok`, and `~/.vibe` were never read or modified.
- Each tested hook emitted an **exact 8,192 UTF-8 byte** encoded payload including the full JSON envelope (or raw stderr text for `asyncRewake`) and trailing `\n`.
- Delivery completeness was verified by checking distinct head and tail markers (or 50-byte indexed offset blocks `[0000:...]..[8150:...]` for `asyncRewake` stderr) in the assistant output or session journal.
- Because the tested payload size was 8,192 bytes (the hub's own `WAKE-4` ceiling), every passing measurement establishes **at least 8,192 B delivered complete (payload size tested)**, not an upper CLI truncation cap.

## Verified Channels

### macOS (`darwin arm64`)

| CLI | Build | Event | Encoded envelope | Tested payload | Result |
|---|---|---|---|---:|---|
| `claude` | `2.1.348` | `UserPromptSubmit` | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` + `\n` | `8,192 B` | PASS — head and tail tokens echoed intact (at least 8,192 B delivered complete) |
| `claude` | `2.1.348` | `PostToolUse` | `{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"..."}}` + `\n` | `8,192 B` | PASS — head and tail tokens echoed intact (at least 8,192 B delivered complete) |
| `claude` | `2.1.348` | `Stop` | `{"decision":"block","reason":"..."}` + `\n` | `8,192 B` | PASS — head and tail tokens echoed intact (at least 8,192 B delivered complete) |
| `claude` | `2.1.348` | `SessionStart` (`asyncRewake` stderr, exit 2) | plain UTF-8 stderr blocks `[0000:...]..[8150:...]` + `\n` | `8,192 B` | PASS — all 50-byte offset blocks `0000` through `8150` arrived intact with zero gaps (at least 8,192 B delivered complete) |
| `vibe` | `3.1.4` | `pre_agent` | `{"hook_specific_output":{"additional_context":"..."}}` + `\n` | `8,192 B` | PASS — head, full filler (`8,101` bytes), and tail verified intact in session journal (at least 8,192 B delivered complete) |
| `vibe` | `3.1.4` | `post_tool` | `{"hook_specific_output":{"additional_context":"..."}}` + `\n` | `8,192 B` | PASS — head, full filler (`8,101` bytes), and tail verified intact in session journal (at least 8,192 B delivered complete) |
| `vibe` | `3.1.4` | `post_agent` | `{"decision":"deny","reason":"..."}` + `\n` | `8,192 B` | PASS — head, full filler (`8,119` bytes), and tail verified intact in session journal (at least 8,192 B delivered complete) |
| `agy` | `1.5.32` | `Stop` | `{"decision":"continue","reason":"..."}` + `\n` | `8,192 B` | PASS — head and tail tokens echoed intact (at least 8,192 B delivered complete). `PreInvocation` stays pointer-only (`MSG-7`). |

### Linux (`Ubuntu 6.8.0-151-generic x86_64`)

| CLI | Build | Event | Encoded envelope | Tested payload | Result |
|---|---|---|---|---:|---|
| `claude` | `2.1.348` | `UserPromptSubmit` | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` + `\n` | `8,192 B` | PASS — head and tail tokens echoed intact (at least 8,192 B delivered complete) |
| `claude` | `2.1.348` | `PostToolUse` | `{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"..."}}` + `\n` | `8,192 B` | PASS — head and tail tokens echoed intact (at least 8,192 B delivered complete) |
| `claude` | `2.1.348` | `Stop` | `{"decision":"block","reason":"..."}` + `\n` | `8,192 B` | PASS — head and tail tokens echoed intact (at least 8,192 B delivered complete) |
| `claude` | `2.1.348` | `SessionStart` (`asyncRewake` stderr, exit 2) | plain UTF-8 stderr blocks `[0000:...]..[8150:...]` + `\n` | `8,192 B` | PASS — all 50-byte offset blocks `0000` through `8150` arrived intact with zero gaps (at least 8,192 B delivered complete) |
| `vibe` | `3.1.4` | `pre_agent` | `{"hook_specific_output":{"additional_context":"..."}}` + `\n` | `8,192 B` | PASS — head, full filler (`8,095` bytes), and tail verified intact in session journal (at least 8,192 B delivered complete) |
| `vibe` | `3.1.4` | `post_tool` | `{"hook_specific_output":{"additional_context":"..."}}` + `\n` | `8,192 B` | PASS — head, full filler (`8,095` bytes), and tail verified intact in session journal (at least 8,192 B delivered complete) |
| `vibe` | `3.1.4` | `post_agent` | `{"decision":"deny","reason":"..."}` + `\n` | `8,192 B` | PASS — head, full filler (`8,128` bytes), and tail verified intact in session journal (at least 8,192 B delivered complete) |
| `agy` | `1.5.32` | `Stop` | `{"decision":"continue","reason":"..."}` + `\n` | `8,192 B` | PASS — head and tail tokens echoed intact (at least 8,192 B delivered complete). `PreInvocation` stays pointer-only (`MSG-7`). |

## Unmeasured CLIs (Remain Blank / Pointer-Only)

- `codex` (`0.177.3` macOS / `0.167.0` Linux): hooks load only from `$CODEX_HOME/hooks.json` with no project hook file; we do not modify `~/.codex` or copy auth files into a temporary directory.
- `gemini` (`0.66.0` macOS / not installed on Linux): macOS invocation failed upstream client authentication (`IneligibleTierError`).
- `grok` (`2.0.21` macOS / `1.0.104` Linux): account usage limit reached during measurement; left untouched.
- `cursor-agent` (macOS Grok symlink / Linux `2026.11.22-e9042b2`): account usage limit reached during measurement; left untouched.
