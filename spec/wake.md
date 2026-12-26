# The wake contract

Part of the talky v0 contract (specification revision 10). Each rule has an id, and a test names
the rule it checks. How the rules are kept and changed is in [README.md](README.md).

Rules for every CLI:

- **WAKE-1.** **A message enters a session only as the answer to a request that the session made
  itself:** a hook's request ([HTTP-23](http-v0.md)), an open wait (WAKE-10), or the
  seat's own `talky unread` ([HTTP-9](http-v0.md)). talky pushes nothing in. A wake is the answer to
  an open wait, and a notification, where these rules say the word, is that answer. A message is
  read only after successful full output and confirmation ([RCPT-5](receipts.md)).
- **WAKE-2.** **talky never reads a screen, never types into a terminal, and never answers a
  prompt.** It starts no CLI and wraps none: a session is launched as its person launches it.
- **WAKE-3.** **talky does nothing about a `blocked` seat.** It answers no dialog and sends nothing
  to end one. Senders see the word.
- **WAKE-4.** **The hub selects the output once.** For HTTP-10, start with the seat's unread records in local sequence order. Skip active holds and every record whose persisted `notifiedCount` is at least 3. This count belongs to the receipt and survives restart, rejoin and rename. Without an eligible ordinary message keep waiting. A notice cannot wake a session. The cap applies to waits only. Subsequent ordinary turn hooks and `talky unread` can still deliver unconfirmed bodies.

  **Encoding budget.** For each hook, including listener and hold output, the hub uses the smaller of 8,192 UTF-8 bytes and the verified limit for that platform, CLI build and output channel in `docs/clis.md`. A blank or inapplicable limit permits only the fixed local pointer `Run talky unread.` on a supported channel. If even that cannot be emitted safely, offer nothing. Include escaping, the vendor envelope, any join line and final newline in the byte count. Never truncate a body or let a client repack the answer.

  **Wait selection.** For a manual wait use the full eligible list. For a hook-driven wait take the longest whole prefix fitting the encoding budget. If that prefix lacks an ordinary body, discard it and emit only the pointer for the oldest eligible ordinary message. In particular a fitting notice followed by an oversized ordinary message triggers the pointer alone. No join line or notice can trigger a wait by itself.

  | Wait result | Increment notified and hold for 10 seconds | May confirm after full output |
  |---|---|---|
  | Whole prefix with an ordinary body | All and only included IDs, including included notices | Exactly the same set |
  | Pointer only | Only the triggering ordinary ID | Empty set, no offer token |
  | No answer or 204 | Empty set | Empty set |

  **Turn hooks.** HTTP-23 runs at startup or a turn boundary. Exclude active holds. A turn-end continuation event (`Stop`, `AfterAgent`, `post_agent`) never blocks a turn for a pointer, `DISC-9` join line, or notice alone: it emits only when an inline ordinary message fits, routing pointer continuations through HTTP-10 and leaving a pending join line or notice for a non-blocking entering hook or the next ordinary message. Non-blocking entering hooks can show a notice or `DISC-9` line alone. Apply the same encoding budget and whole-prefix rule, without requiring an ordinary body on entering hooks. If the first body cannot fit, print only the pointer or a pending join line. Hold only offered body IDs for 10 seconds and never increment notification counts here. No pointer, join line, omitted suffix or failed write confirms any body. Manual `talky unread` has no hook budget.
- **WAKE-5.** Removed 2026-12-09. No notice is written after 2 min unread; the sender asks `talky
  receipts` or `talky send --wait` ([RCPT-11](receipts.md)). The line keeps its id.
- **WAKE-6.** **Do not interrupt a working seat.** Offer eligible data or a local pointer at the next measured turn hook under WAKE-4. Otherwise the person can run `talky unread`. WAKE-7 applies to an existing wait.
- **WAKE-7.** **Presence alone does not veto an eligible wait.** WAKE-4 governs eligibility. The CLI controls how it handles an answer during a turn or dialog.
- **WAKE-8.** **A notice wakes nobody** ([MSG-15](messages.md)).
- **WAKE-9.** **talky writes hooks into a user's CLI settings only when a person runs `talky install
  <cli>`** ([DISC-23 and DISC-24](discovery.md)).
- **WAKE-12.** **An ordinary hook request has a one-second deadline.** On timeout before output, stay silent and leave the work unread. A separate bounded listener or turn-end hold under WAKE-10 may intentionally wait longer, within its vendor timeout. The ordinary deadline creates no recurring timer.

### The idle wakes

- **WAKE-10.** **Two idle wakes.** Each is an open `wait` on the hub, held by the seat's own
  session, and its mode is the row's `wake`. A CLI uses one of them, the simplest it offers, as
  `docs/clis.md` records; there is no second. A seat with no wait open is not woken while it is
  idle: it reads at its next turn, by its hook or by running `talky unread` (WAKE-6).

| Wake | How a turn starts | `wake` |
|---|---|---|
| 1. The listener | The session runs `talky wait` in the background, by a hook of the CLI or as a task the agent keeps; its end starts a turn | `listener` |
| 2. The turn-end hold | The turn-end hook waits for the next message and continues the turn with it | `hold` |

- **WAKE-13.** Removed 2026-12-09. It said what `talky run` did when it could not type, and `talky
  run` is gone (WAKE-2). The line keeps its id.

- **WAKE-11.** **Use `docs/clis.md` as the single measurement record** for platform, CLI build, trusted scope, event, output channel and wait. Codex was measured at 0.177.3 on macOS and 0.167.0 on Linux. Kimi, GLM and DeepSeek through Claude Code follow its listener. A measured event cannot override MSG-7 or WAKE-4. Do not promise persistent wake after a hold expires.
