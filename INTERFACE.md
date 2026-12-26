# talky v0: shared interface

This is the concise implementation interface for protocol 0, specification revision 10, and M2
local discovery and peer hubs. The normative contract is in `spec/`. Where code or this file and
`spec/` differ, `spec/` is right.

## Ground rules

- Runtime: Bun 1.4.5 and TypeScript, zero dependencies, no build step. Run `talky <verb>` or
  `bun src/cli.ts <verb>`.
- `$TALKYAI_HOME` defaults to `~/.talkyai`; tests always isolate it under a temporary `HOME`.
- Each hub's runtime state is local to one account and one machine. The hub serves HTTP/1.1 + JSON
  over a mode-0600 Unix socket only; peer hubs exchange frames through `talky peer` over the
  account's SSH. There is no TCP listener.
- Runtime and tests never alter `~/.claude`, `~/.codex`, `~/.gemini`, `~/.cursor`, or `~/.grok`.
  The only exception is a person's explicit `talky install <cli> [--scope project|home]` or `talky uninstall <cli> [--scope project|home]`.
- talky never reads a screen, types into a terminal, answers a prompt, starts an agent CLI, or
  wraps one.

## Local state and identity

`$TALKYAI_HOME` contains only:

| Path | Purpose |
|---|---|
| `hub.sock` | Local HTTP socket |
| `hub.db` | SQLite registry, messages, receipts, and durable state |
| `hub.lock/` | Single-hub startup lock |
| `installed.json` | Home-scope CLI names used to refcount shared hook files |

The hub stores presence with the registration. On restart it checks local process identity
and treats live registrations as `unknown` until a hook reports state again. A missing process
is `offline`. The other states are `working`, `idle` and `blocked`. A hook's `working` expires to
`unknown` after 120 seconds. `away` is a reason shown to senders and does not change delivery.

A seat address is `name@group`. A group address is `@group`. Use `--as` to select a local seat
explicitly. Otherwise `/v0/whoami` checks live local registrations along the parent chain up to
and including the nearest recognized CLI. Seat requests carry `seat` and `epoch`. A stale epoch
is refused.

## M2 discovery and installation

A session is either **joined** (it has a registry row and address) or **seen** (a scan found its
process, but it has no row).

- `talky install <cli> [--scope project|home]` adds measured hooks from `docs/clis.md`. Each installed command is
  `talky hook <event>`. Session start joins and starts the hub if needed. `TALKY_OFF=1` disables hook behavior.
  Inside a git checkout, including a worktree whose `.git` is a file, the default scope is `project`. Outside a repository the default is `home`.
- Only the initial hook join reads `TALKY_SEAT` (legacy fallback `TALKYAI_SEAT`).
  Session end marks the row offline and preserves its PID and start time. A new session in
  the same process, including after `/clear`, keeps its current address and updates the session ID.
  Without an initial address the hub derives
  `<cli>@<folder>`, normalizes the final folder component, and allocates `<cli>-2`, `<cli>-3`, etc.
  A dead derived row on the same machine may be taken over; a live or person-named row may not.
- `talky scan` reads only executable path, parent, start time, and working directory from processes
  owned by the account. It reads no arguments, environment, CLI files, prompts, terminals, or
  screens, and persists nothing. Seen sessions cannot receive messages.
- `talky who --all` includes joined and offline rows plus an on-demand scan for each known machine.
- Install preserves all non-talky settings, is idempotent, refuses malformed JSON, and requires
  `--replace` when an existing talky entry differs. `--dry-run` writes nothing. Uninstall removes
  only talky's entries. Home scope records each target in `installed.json` and refcounts a shared
  settings file. Native Cursor Agent is stored as `cursor-agent#native`, separate from the
  Grok-symlink record. Claude, Grok, and the Grok-symlink cursor-agent share one Claude file. Native Cursor
  Agent uses its own `.cursor/hooks.json` and does not share that file. Installing the other Cursor
  form is refused until the current one is uninstalled. Project scope edits only the
  project file and does not touch `~/.claude`, `~/.cursor`, `~/.gemini`, `~/.vibe`, or `installed.json`.

| CLI | `--scope project` | `--scope home` |
|---|---|---|
| `claude`, `grok` | `<repo>/.claude/settings.local.json` | `~/.claude/settings.json` |
| `cursor-agent` | Grok symlink: `<repo>/.claude/settings.local.json`. Native Cursor Agent: `<repo>/.cursor/hooks.json` | Grok symlink: `~/.claude/settings.json`. Native Cursor Agent: `~/.cursor/hooks.json` |
| `agy` | `<repo>/.agents/hooks.json` | `~/.gemini/config/hooks.json` |
| `gemini` | `<repo>/.gemini/settings.json` | `~/.gemini/settings.json` |
| `vibe` | `<repo>/.vibe/hooks.toml` | `$VIBE_HOME/hooks.toml` (default `~/.vibe/hooks.toml`) |
| `codex` | none (home only) | `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`) |

Codex 0.177.3 has no project hook file. Inside a repository, `talky install codex` exits 1 until you pass `--scope home`. `--scope project` outside a repository exits 1 and says to re-run with `--scope home`. Grok 2.0.15 needs the repo folder trusted before project hooks run. cursor-agent needs that trust only when it is the Grok symlink. Native Cursor Agent reads `.cursor/hooks.json` (`version: 1`). Vibe project hooks need `vibe --trust` or a trusted folder.

Only the measured CLI/version facts in `docs/clis.md` bind. Unmeasured targets are refused.

## Socket-only hook and wake flow

`talky hook <event> [--cli <cli>] [--hold] [--listen]` is the installed one-line hook (`DISC-28`). It joins on `SessionStart`, `session_start`, and native Cursor `sessionStart`, reports presence at turn boundaries, prints waiting output from the hub answer (bodies only on verified `docs/clis.md` channels, otherwise the fixed local pointer `Run talky unread.`), and marks `offline` on session end. Native Cursor `sessionStart` and `postToolUse` use `{"additional_context":"..."}` (pointer-only until measured). It does not send, decide, type, read the screen or config, or start a timer. Turn hooks run `hooks/talky`, which uses system perl on one keep-alive Unix socket and does not start Bun. When perl is missing or the answer is not HTTP, the same command falls back to Bun.

1. A turn-boundary event sends `POST /v0/hook?pid=...&cli=...&event=...` over `hub.sock` with an empty body and a one-second timeout. The hub checks the process and any explicit selectors before changing state.
2. The hub updates presence and packs output once under WAKE-4, capped at the smaller of 8,192 encoded bytes and the verified channel limit in `docs/clis.md`. Unknown or unmeasured builds receive only the fixed local pointer `Run talky unread.`. For a full offer it returns `Talky-Offer`, `Talky-Through` and `Talky-Epoch`. An empty response has status 204. `Talky-Hold: 1` requests a turn-end hold on hold-based CLIs (continuation pointers on listener CLIs like Claude return 204 without `Talky-Hold` so the listener handles the capped wake).
3. After successful full output the command sends `POST /v0/hook/shown?...&offer=<id>&through=<seq>&epoch=<epoch>`. Only that offer's messages are marked read. A join notice or pointer alone carries no confirmation headers.
4. The request gives up after 1 second and never fails the host CLI. With `--hold` at `Stop` / `AfterAgent` / `post_agent`, or when the hub sends `Talky-Hold`, an empty response may run `talky wait --mode hold`. `--listen` opens one listener wait instead of posting. Both waits sit outside the 1-second hot path.

Hook output envelopes (`<lines>` is the verified-channel body prefix up to 8,192 B, or `Run talky unread.` on pointer-only channels such as `agy` `PreInvocation`, `grok`, `cursor-agent`, `codex`, `gemini`, and unmeasured builds):

| CLI/event | JSON |
|---|---|
| Default event | `{"hookSpecificOutput":{"hookEventName":"<event>","additionalContext":"<lines>"}}` |
| Claude, Codex, Grok, Cursor `Stop` | `{"decision":"block","reason":"<lines>"}` |
| Native Cursor `sessionStart` / `postToolUse` | `{"additional_context":"<lines>"}` (pointer-only until measured) |
| Gemini `AfterAgent` | `{"decision":"deny","reason":"<lines>"}` |
| `agy` `Stop` | `{"decision":"continue","reason":"<lines>"}` |
| `agy` `PreInvocation` / `SessionStart` | `{"injectSteps":[{"systemMessage":{"systemMessage":"Run talky unread."}}]}` (pointer-only, `MSG-7`) |

An idle wake is one open `/v0/wait`: either `listener` or turn-end `hold`, never both. Claude's
`asyncRewake` listener writes received output to `stderr` and exits 2 so Claude starts a turn; only
a full body offer confirms via `POST /v0/hook/shown` (echoing `offer`, `epoch`, and `through`) after
successful output — a pointer never posts `read`. Manual `talky wait` writes to `stdout` and posts
`POST /v0/receipt`. Notices wake nobody.

## M2 peer hubs

Each machine runs its own hub, with a durable UUID `hubId` and a human-readable `hubName`. A seat
uses only its local hub. `talky link <host>` keeps an outbound, batch-mode
`ssh <host> talky peer` process running; `talky peer` bridges newline-delimited frames on stdin and
stdout to the remote hub's local socket. Talky opens no port, owns no SSH key or configuration, and
never prompts through SSH.

Hubs exchange registrations, messages, recipient choices and receipts over direct links.
Each hub assigns its own `seq`. Snapshots carry a topic's original writer and timestamp.
The accepting hub reads the dialing hello first. Each side commits the incoming rows and topics
only after validating the snapshot ACK. Each direction allows up to 32 outstanding numbered
frames and repeats refusals from the last 32 results in cumulative ACKs.

During a temporary outage the hub queues messages for active links. Unlinking revokes the peer
and its aliases, removes cached registrations and retains pending work. To resume, run
`talky link <peerId>` on the accepting side first, then `talky link <host>` on the dialing side.
Check `talky links` for `history_mismatch` after restoring a backup. Reconcile missing data before
explicitly linking again on the dialing side. A numbering reset replays surviving work and
cannot restore lost messages. If both hubs dial, initiate recovery from the lower hub ID.

If two hubs claim the same name, the losing hub keeps its unread work locally. A derived
registration moves to a free suffix. A named registration gets a reserved offline recovery
address in `talky who`. Run `talky join <recovery-address>` there to recover the inbox.
Receipts retain the original address and accepting hub ID. A refusal or unresolved peer
interrupts `send --wait` with nonzero status. Inspect `talky receipts <messageId>` for details.

## CLI verbs

| Command | Contract |
|---|---|
| `talky hub` | Run the local protocol-0 hub in the foreground |
| `talky join <name@group\|@group> [--cli C] [--cli-version V] [--pid P] [--session S] [--model M]` | Register/move a seat or join another group; `--hook` performs session-start discovery (`cliVersion` uses the versioned executable path first, then `--cli-version` or hook `cli_version` for the matching CLI) |
| `talky hook <event> [--cli C] [--hold] [--listen]` | Minimal hook: join on session start, post the event, print waiting messages, and optionally hold or listen |
| `talky leave [@group]` | Leave a group, or remove the seat row |
| `talky send [--notice] [--reply-to ID] [--wait[=S]] <to> <text>` | Send to a seat or joined group; sender makes a UUIDv7 id. `--wait` waits up to 30 seconds by default for peer expectations to settle and every receipt to become read |
| `talky unread` | Print unread messages oldest first, flush, then post `read` receipts |
| `talky wait [--mode listener\|hold] [--timeout S] [--hook EVENT] [--async-rewake]` | Long-poll; `--hook` implies `hold` and formats hook JSON |
| `talky history [--with ADDR] [--after SEQ] [--limit N] [--since-read]` | Print ordered message history, preceded by `# seq is this hub's own` when non-empty |
| `talky who [seat\|@group] [--all]` | Show registry, presence, wake, groups, away, and unread; link-offline rows include `was` and `linkDownSince`, and `--all` shows each machine's link and scan |
| `talky whoami` | Resolve the caller from its parent PID chain |
| `talky receipts <messageId>` | Show each recipient's `sent`, `delivered`, `notified`, and `read` state, plus `waiting for <hub>` while a peer has not answered with its recipients |
| `talky away "<reason>"` / `talky back` | Set or clear away state |
| `talky topic <@group> <topic>` | Set the group's last-write-wins topic |
| `talky show --seat S --cli C --event E` | Fetch unread messages and emit the CLI's hook output shape |
| `talky scan [--json]` | List local recognised agent processes that are seen but not joined |
| `talky detect [--json]` | Report binaries, allowlisted config names, hook events, and local running or joined CLIs. Drops secrets, command text, and remote or offline seats |
| `talky install <cli> [--scope project\|home] [--dry-run] [--replace]` | Install measured hooks into the project or home file |
| `talky uninstall <cli> [--scope project\|home]` | Remove only talky's entries; home scope refcounts the shared Claude file |
| `talky presence [seat]` | Print current hub presence |
| `talky link <host\|peerId> [--cmd ...\|--cmd-json ...\|-- ...]` | Start a batch-mode SSH link by host or resume a saved link by peer ID. Rearming an accepting-only link starts no dial |
| `talky unlink <host\|peerId>` | Stop dialing the host and close its live stream without discarding queued frames |
| `talky links` | Show this hub and every link's peer id/name, state, age, pending frame count, and error |
| `talky peer` | Internal stdio bridge used on the remote side of SSH; starts the local hub if needed and passes peer frames only |

Commands that act as a seat also accept `--as <name@group>`.

## `/v0` HTTP routes

All routes use HTTP/1.1 + JSON on `hub.sock`. GET seat calls put `seat`/`epoch` in the query; POST
seat calls put them in the body. Hook routes require live PID process binding (plus agreement of any
supplied `seat`, `session`, `cli`, or `startedAt` selectors); `POST /v0/hook/shown` also requires
the issued `offer`, `epoch`, and `through`. `whoami` carries neither `seat` nor `epoch`.

| Route | Purpose |
|---|---|
| `GET /v0/health` | Protocol number, hub time, `hubId`, and `hubName` |
| `GET /v0/events` | Read-only NDJSON stream (`ready`, `message`, `read`; optional `?seat=...`), zero timers, marks nothing and sets no hold; disconnects slow subscribers at 256 KiB queued |
| `POST /v0/join` | Create or replace a registry row and epoch |
| `POST /v0/leave` | Remove the row |
| `POST /v0/groups/join`, `POST /v0/groups/leave` | Change group membership |
| `POST /v0/send` | Store a message and return per-recipient presence, receipt, and push |
| `GET /v0/unread` | Return unread messages by `seq`; marks nothing |
| `POST /v0/receipt` | Record `delivered`, `notified`, or `read` after output is written |
| `GET /v0/wait` | Long-poll in `listener` or `hold` mode. A handoff records notification. Reading requires confirmation |
| `GET /v0/history` | Return the caller's messages by `seq` |
| `GET /v0/who` | Return registry rows. A startup lookup by `pid` and `start` includes offline local bindings. Use `all=1` for linked machines and scans |
| `GET /v0/whoami` | Match a live local parent within the nearest CLI boundary |
| `GET /v0/receipts/:id` | Return receipts keyed by `hubId` and original `seat`, `waitingFor` and optional `refused` and `unresolvedPeers` |
| `POST /v0/presence` | Apply an ordered hook/link presence update |
| `POST /v0/away` | Set or clear an away reason |
| `POST /v0/topic` | Set a group topic |
| `POST /v0/hook` | Update presence and return eligible hook output |
| `POST /v0/hook/shown` | Confirm only the matching process, epoch, offer and printed range |
| `POST /v0/links` | Add or re-arm a host link with optional `cmd` string array; return host, peer identity, connection state, and error |
| `POST /v0/unlink` | Revoke a host or peer ID and remove its cached registrations |
| `GET /v0/links` | Return this hub's id/name and its configured links, connection state, errors, and pending counts |
| `GET /v0/peer/stream?conn=<id>` | Open one side of the peer NDJSON stream for a connection id |
| `POST /v0/peer/frame?conn=<id>` | Give one NDJSON frame line to that connection |

A message contains `messageId`, `seq`, `contextId`, `kind`, `from`, `to`, `text`, `sentAt`, and
optional `replyTo`. Ordering is always `seq`. A notice cannot be replied to and wakes nobody.
Hook and wait output follows `WAKE-4`: the hub packs the longest whole unread prefix fitting the
8,192-byte / verified-channel budget (or emits only `Run talky unread.` on pointer-only/unmeasured
channels), places offered IDs on a 10-second hold, and caps wait notifications at three per message
with no repeat timer. Manual `talky unread` returns all unread messages without a hook budget. A
`working` seat receives output on eligible entering hooks, `blocked` is held, an open wait is
answered when eligible, and idle/unknown/offline without a wait are not interrupted.

## Peer frame protocol

Each peer frame is one NDJSON line with `v: 0` and one of these `type` values:

| Type | Purpose |
|---|---|
| `hello` | First frame each way: protocol number, `hubId`, and `hubName` |
| `row` | Whole owned seat row, including ownership, or a deletion |
| `topic` | Last-write-wins group topic with its time and owning hub |
| `message` | Message accepted by one hub and sent to a recipient hub |
| `recipients` | Recipient seats selected by the receiving hub, including an empty answer |
| `receipt` | Forward-only `delivered`, `notified`, or `read` receipt state |
| `scan-ask`, `scan-answer` | On-demand `who --all` scan request and machine answer |
| `ping`, `pong` | Link liveness |
| `ack` | Highest durable numbered frame written by the receiver |
| `error` | Protocol, validation, identity-conflict, or seat-ownership refusal |

`message`, `recipients`, and `receipt` carry a per-peer `n` and remain in the sender's durable
outbox until `ack`. After `hello`, each hub sends its owned rows, owned topics, and current `ack`,
then resumes its outbox. Duplicate numbered frames are idempotent. Only one stream survives when
both hubs dial, silent links are closed and retried with bounded backoff, and a peer id change is
refused until `talky link` is run again.
