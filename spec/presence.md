# Presence

Part of the talky v0 contract (specification revision 10). Each rule has an id, and a test names
the rule it checks. How the rules are kept and changed is in [README.md](README.md).

| Id | Word | It means |
|---|---|---|
| PRES-1 | `working` | A turn is running |
| PRES-2 | `idle` | No turn is running and the CLI waits for input |
| PRES-3 | `blocked` | The CLI waits for a person to answer a dialog (permission, trust, login, a question), as the CLI's own hook reports it. talky shows it to senders and does nothing about the dialog ([WAKE-3](wake.md)) |
| PRES-4 | `offline` | A process that is gone, or a machine that this hub has no link to |
| PRES-5 | `unknown` | None of the above can be said from a source |

- **PRES-6.** A presence record is `seat`, `state`, `since`, `source`, and `away` (a reason, or
  nothing).
- **PRES-7.** **Sources:** `hook` (the CLI's own hooks), `none`, and `link` (said by a hub that has
  no link to the seat's machine). There is no other source: no screen, no terminal manager, no
  multiplexer.
- **PRES-8.** **When two words apply, `blocked` wins over `working`, and `working` over `idle`.**
- **PRES-9.** **`unknown` is an honest answer and is preferred to a guess.**
- **PRES-10.** **A `working` word from a hook is trusted for 120 s** after the last hook event.
  After that the word is `unknown`.
- **PRES-11.** **A hub says `offline` for its own seat when the process is gone.** For a seat of
  another machine it repeats what that machine's hub said, and says `offline` itself, with the
  source `link`, when it has no link to that machine. So a seat can be `idle` at home and `offline`
  from the other machine. Both are true: `offline` with the source `link` means "not reachable from
  here".
- **PRES-12.** **Order presence within one owning hub.** It issues `presenceN` (the `n` of presence reports) within its registration epoch. Reject invalid states and ignore non-increasing updates for the same epoch. Resolve the winning claim first. Only the winner supplies presence, starting its own counter in a new epoch. Never compare counters across owners or let a losing update resurrect a claim.
- **PRES-13.** **`away`** is set by `talky away "<reason>"`, shown to every sender, and cleared by
  the seat's next `send` or by `talky back`. A reason is one line, up to 4,096 UTF-8 bytes with no CR or LF. It changes no push.

- **PRES-14.** **Stored state alone cannot establish liveness.** After the hub restarts, a seat
  on the hub's own machine is `offline` if its process is gone or its observed start time differs, and otherwise `unknown` until its
  next hook event.
