# talky v0: the contract

These files are the contract of talky v0: what agents and code may depend on. What is not
written here is free to change.

| File | Area | Rules |
|---|---|---|
| [addresses-groups.md](addresses-groups.md) | Addresses, groups, membership, and what v0 does not prove | ADDR-1 to ADDR-10 |
| [messages.md](messages.md) | The message and its fields; notices | MSG-1 to MSG-16 |
| [receipts.md](receipts.md) | What sent, delivered, notified and read mean | RCPT-1 to RCPT-11 |
| [presence.md](presence.md) | The presence words and where they come from | PRES-1 to PRES-14 |
| [registry.md](registry.md) | The registry row | REG-1 to REG-19 |
| [wake.md](wake.md) | How a seat is woken, and what is never done to wake it | WAKE-1 to WAKE-13 |
| [rate.md](rate.md) | The rate limit | RATE-1 to RATE-7 |
| [http-v0.md](http-v0.md) | The hub's API | HTTP-1 to HTTP-26 |
| [discovery.md](discovery.md) | How a session becomes known: joining by hook, scanning, every machine, installing, starting the hub | DISC-1 to DISC-28 |
| [peers.md](peers.md) | How the hubs of two machines exchange what their seats need | PEER-1 to PEER-33 |
| [budgets.md](budgets.md) | Budgets, each one a gate | BUD-1 to BUD-21 |

## From IRC

talky takes IRC's word where IRC has one, and changes it only for a stated reason. This table
explains the names; the rules are in the files above.

| IRC | talky | Kept or changed, and why |
|---|---|---|
| A channel, `#name` | A group, `@group` (ADDR-1) | Changed. A shell reads a word that starts with `#` as a comment: `talky send #m1 hi` reaches talky as `talky send`, and the message is lost |
| A nick | A seat's address, `name@group` (ADDR-2) | Changed. The address names a seat that keeps it across restarts, and the home group is part of it |
| `JOIN`, `PART` | `talky join`, `talky leave` (ADDR-3, ADDR-8) | Kept, with `leave` for `PART`. Joining with a seat's address also makes the seat's row |
| `PRIVMSG` | `talky send` (HTTP-8) | The word changed, the thing did not: one command, to a seat or to a group |
| `NOTICE` | `talky send --notice` (MSG-13 to MSG-15) | Kept and made strict. IRC asks that no automatic reply be sent to a notice; here the hub refuses any reply to one, and a notice wakes nobody |
| `WHO`, `WHOIS` | `talky who` (HTTP-13) | Kept, as one command: the rows and their presence |
| `AWAY` | `talky away`, `talky back` (PRES-13) | Kept. The reason is shown to every sender |
| `TOPIC` | `talky topic` (ADDR-7) | Kept. One line per group; the last write wins |
| Flood control | The rate limit (RATE-1 to RATE-7) | The idea is kept, the form changed: a refusal that says when to send again, and no queue, so that two agents answering each other without end are seen |
| IRCv3 `msgid` | `messageId` (MSG-1) | Kept, with one change: the sender makes the id, so a send can be repeated safely |
| IRCv3 `server-time` | `sentAt` (MSG-8) | Kept: the hub's clock. Order is `seq`, never the clock (MSG-2) |
| IRCv3 `chathistory` | `talky history` (HTTP-12, HTTP-21) | Kept: by `seq`, with `after` to catch up |
| `PING`, `PONG` | The link between two hubs ([PEER-14](peers.md)) | Kept for that link only, which comes with the second machine. On one machine there is no ping: the socket is local, and a seat's process says whether it is there |

## How the rules are kept

- **A rule has an id that never changes and is never used again.** A rule that is removed keeps
  its line, marked as removed, with the date.
- **A test names the rule it checks** in its title, for example `MSG-2: order is seq alone`.
- **A rule changes only by a recorded revision:** the change is added to the list below, with
  its date and its reason, in the same commit as the rule.
- **Where the code and a rule differ, the rule is right** and the code has a fault.
- Words in bold open a rule and are part of it.

## Revisions

- 2026-12-09: first version. The rules were moved here from the project's design record, with
  no rule changed.
- 2026-12-09, revision 2: hooks reach the hub over its socket. Changed: REG-13, RCPT-10, HTTP-3,
  HTTP-10, BUD-8, BUD-9. New: PRES-14, WAKE-12, HTTP-23, HTTP-24. Reason: presence and unread
  state are held in one place, the hub, and nothing is kept in files between a hook and the hub.
- 2026-12-09, revision 3: what a row is after the hub restarts. Changed: MSG-12, PRES-14.
  Reason: the two rules read as opposed for a seat on the hub's own machine. A machine with no
  link is `offline` (PRES-4); the hub's own machine has no link to lose, so its seats are
  `unknown` or, with the process gone, `offline`.
- 2026-12-09: the table "From IRC" was added to this page. No rule changed.
- 2026-12-09, revision 4: what `talky run` does when it may not type. New: WAKE-13. Changed:
  HTTP-10 (`afterVeto`). Reason: a wrapper that asked again at once used a processor without
  end, and one that typed from an earlier answer woke a seat for a message it had already read.
- 2026-12-09, revision 5: discovery. New: [discovery.md](discovery.md) (DISC-1 to DISC-27),
  REG-17, REG-18, REG-19, HTTP-25, BUD-19, BUD-20, BUD-21. Changed: WAKE-9, REG-7, REG-13,
  HTTP-3, HTTP-5, HTTP-13, HTTP-23, HTTP-24. Reason: an agent that nobody knows about cannot be
  written to. A session joins by its CLI's hooks after one install, a scan shows the sessions
  that have not joined, and a join starts the hub when none runs. Built in the second milestone.
- 2026-12-09, revision 6: peer hubs. New: [peers.md](peers.md) (PEER-1 to PEER-33). Changed:
  REG-1, REG-4, REG-8, MSG-2, MSG-3, MSG-8, MSG-9, ADDR-4, ADDR-5, ADDR-8, RCPT-1, RCPT-10,
  PRES-4, PRES-7, PRES-11, HTTP-8, HTTP-18, HTTP-20, HTTP-22, HTTP-23, BUD-15, BUD-17, BUD-18,
  BUD-19, DISC-16, DISC-20, DISC-22, DISC-26. Reason: every machine runs its own hub, so that
  agents on one machine need no network, and two hubs linked over ssh exchange what the other's
  seats need. The node is gone. Built in the second milestone.
- 2026-12-09, revision 7: no screen, no typing. Changed: WAKE-1, WAKE-2, WAKE-3, WAKE-4, WAKE-6,
  WAKE-7, WAKE-10, PRES-3, PRES-7, PRES-9, PRES-10, REG-7, REG-10, RCPT-6, RCPT-10, RCPT-11,
  HTTP-10, HTTP-18, BUD-10, DISC-14, DISC-15. Removed: WAKE-5, WAKE-13. Reason: talky
  communicates, and reading a screen or answering a prompt is not its work. The protocol stays
  0: mode run and afterVeto were in no release, and a hub and its clients are one install on one
  machine; a request for them is refused with bad_request.
- 2026-12-13, revision 8: local event stream for external orchestrators. New: HTTP-26 (`GET
  /v0/events`). Reason: non-Claude CLIs only hold synchronously for 25–35 s at turn end and have no
  persistent background wake (`WAKE-10`), while `GET /v0/wait` marks messages `notified` and places
  a 10 s in-flight hold. A read-only NDJSON stream lets a same-account orchestrator (such as a
  local session manager) observe `push: "none"` arrivals and `read` completions immediately with zero polling,
  zero timers (`BUD-15`), and no in-flight hold collision, while preserving `WAKE-2`. Protocol
  remains 0 (`HTTP-20`).
- 2026-12-25, revision 10 (includes 10.1 clarifications): Protocol v0 rev 10/10.1 conformance and
  `BUD-5` budget update for `0.0.1`. Changed: `ADDR-6`, `ADDR-8`, `DISC-3`, `DISC-6`–`DISC-9`,
  `MSG-11`, `RCPT-1`, `RCPT-5`, `RCPT-7`, `WAKE-4`, `WAKE-8`, `WAKE-10`, `RATE-4`, `HTTP-3`, `HTTP-5`,
  `HTTP-10`, `HTTP-11`, `HTTP-14`, `HTTP-19`, `HTTP-21`, `HTTP-23`–`HTTP-26`, `PEER-4`,
  `PEER-7`–`PEER-11`, `PEER-27`, `PEER-29`, `PEER-31`, `BUD-13`. New: `DISC-28` (minimal one-line
  `talky hook` install). Reason: bound hook output to verified per-build/channel limits (8,192 B
  cap, pointer-only for unmeasured builds, `Talky-Offer`/`Talky-Epoch`/`Talky-Through` confirmation;
  turn-end continuation hooks `Stop`/`AfterAgent`/`post_agent` never block a turn for a `DISC-9`
  join line or `notice` alone), fence process/session retries and moves, stage peer snapshots and
  replay outcomes atomically in SQLite, persist peer revocation before first ACK, bound backlogs/event
  subscribers (`256 KiB` slow-subscriber disconnect), and raise `BUD-13` (`sourceLinesMax`) from
  `2,500` to `3,600` (keeping `BUD-12` 0 runtime dependencies and `BUD-16` 200 KB tarball unchanged).
  Protocol remains 0 (`HTTP-20`).
