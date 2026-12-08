# talking prototype: the shared interface

The contract between the three seats of the talking prototype. Change it only through the
lead (architect).

## Ground rules

- **Runtime:** Bun 1.4.5 and TypeScript, no dependency, no build step. Run with
  `talky <verb>` (or `bun src/cli.ts <verb>`).
- **Home:** `$TALKING_HOME`, default `~/.talking`. Tests set it to a temporary folder.
- **Seat name:** `name@group`, for example `alice@demo` and `bob@demo`.
- **Who am I:** `--as name@group`, else `$TALKY_SEAT` / `$TALKING_SEAT`, else the seat record
  matching `process.ppid` or `cwd`.
- **Never** write into `~/.claude`, `~/.codex`, `~/.gemini`, `~/.cursor`, `~/.grok` or any global
  CLI config.
- **Git:** one checkout, no branches. Commit only your own paths, by explicit path, never `-A`.
  End each commit message with the trailer `Agent: <your model> · <your role>`.

## Who owns what

| Path | Owner |
|---|---|
| `src/presence/**`, `hooks/**` | presence builder |
| `src/cli.ts`, `src/delivery/**`, `src/commands/**` | delivery builder |
| `test/**`, `docs/test-report.md` | tester |
| `INTERFACE.md` | lead |

## Files under `$TALKING_HOME`

| Path | Written by | Content |
|---|---|---|
| `seats/<seat>.json` | presence (`register`) | `{ "seat", "cli", "machine", "pid", "cwd", "joinedAt" }` |
| `presence/<seat>.json` | the hook line | `{ "seat", "state", "event" }`; `since` is the file's modification time, so the hook starts no `date` |
| `unread/<seat>/<seq>-<id>.json` | delivery (hub) | one message, see below |
| `ready/<seat>/` | delivery (hub) | one file per hook event (the full hook output for all unread messages) and `ids`, the unread file names it covers |
| `ready/<seat>.printing.<pid>/`, `ready/<seat>.taken.<pid>/` | the hook line, by rename | a claimed folder, then a printed one |
| `read/<seat>/` | delivery (hub) | messages the seat has read |
| `hub.sock`, `hub.db`, `notify.log` | delivery (hub) | |

Every file is written to a temporary name in the same folder, then moved into place.

## presence: `src/presence/index.ts`

    export type State = 'working' | 'idle' | 'blocked' | 'offline' | 'unknown'
    export interface Presence {
      seat: string; state: State; since: string          // ISO, UTC
      source: 'hook' | 'screen' | 'none'
      cli?: string
    }
    export interface SeatRecord { seat: string; cli: string; machine?: string; pid?: number; cwd: string; joinedAt: string }

    export function register(rec: SeatRecord): void       // called by `talky join`
    export function seats(): SeatRecord[]
    export function presence(seat: string): Promise<Presence>
    export function subscribe(seat: string, cb: (p: Presence) => void): () => void   // returns stop

Rules inside `presence(seat)`:

1. No seat record, or `pid` is no longer alive: `offline`, source `none`.
2. A presence file from the hook: its word, source `hook`. If the word is `working` and `since`
   is older than 120 s, go to 3.
3. Otherwise `unknown`, source `none`.

`subscribe` watches the presence file and polls every 2 s when no hook file exists or `working`
is active. It calls back only when the word changes.

Also from presence: `export function run(argv: string[]): Promise<number>` in
`src/presence/cli.ts`, for the verb `talky presence [seat]` (one line per seat:
`seat  state since <instant> (source)`).

## The hook line: `hooks/talky-hook.sh`

    sh hooks/talky-hook.sh <seat> <cli> <event>

1. Writes `presence/<seat>.json`: `UserPromptSubmit` and `PostToolUse` give `working`, `Stop`
   and `SessionStart` give `idle`, `Notification` gives `blocked`. One process started: `mv`.
2. If the event is `UserPromptSubmit`, `PostToolUse` or `Stop`, and `ready/<seat>/` exists:
   it renames the folder to `ready/<seat>.printing.$$` (the claim), prints the file of its event
   with shell built-ins only, then renames the folder to `ready/<seat>.taken.$$` (the read
   mark). Two processes started: `mv` twice. Otherwise it prints nothing and exits 0.
3. It never fails its CLI: any error ends in exit 0 with no output.
4. It never starts `bun`. Budget: 20 ms with or without a message.

The hub does the rest. On a `taken` folder it marks the messages in `ids` read, with the
folder's modification time as the instant, moves their files from `unread/<seat>/` to
`read/<seat>/` and removes the folder. A `printing` folder older than 10 s is put back.

`hooks/claude-settings.sh <seat>` prints a Claude Code settings JSON that calls the hook line on
those five events, with the seat written in.

## delivery: verbs

| Verb | Does |
|---|---|
| `talky hub` | Runs the hub in the foreground: HTTP and JSON on `hub.sock`, SQLite in `hub.db` |
| `talky join name@group [--cli <cli>]` | Calls `register` with `machine`, `pid` and `cwd` |
| `talky send <to> <text>` | `<to>` is `name@group` or `@group`. Prints the message id, then one line per recipient: `seat  state since <instant> (source)  <receipt>; <push>` |
| `talky unread` | Prints the caller's unread messages, oldest first, and marks them read |
| `talky wait [--timeout <s>]` | Stays until a message comes, prints it, marks it read |
| `talky who` | Every seat: presence and unread count |
| `talky receipts <id>` | Per recipient: sent, delivered, notified, read, each with its instant |
| `talky show --seat --cli --event` | For the hook line only: prints the unread messages in that CLI's hook JSON and marks them read after the output is flushed |

**A message:** `{ "messageId", "contextId", "from", "to", "text", "sentAt", "replyTo" }`.
Printed to an agent as: `[<sentAt>] <from> -> <to> (<messageId>): <text>`.

**Receipts:** `sent` when the hub stores it; `delivered` when its file is in `unread/<seat>/`
and the seat has a record; `read` when `unread`, `wait` or `show` gave it to the seat.

**Push, at send time,** per recipient, from `presence(seat)`:

| Presence | Push |
|---|---|
| a `wait` call is open | the call returns the message |
| `idle` or `unknown` | wake via `run-<seat>.sock` (`"talky: new message"`) when `talky run` is active |
| `working` | nothing now; `subscribe`, and prompt as above when it turns `idle` with the message still unread (a Claude Code seat with hooks reads it at its next tool call first) |
| `blocked` | nothing; `subscribe` and prompt when it turns `idle` |
| `offline` | stays `sent` |

One prompt at a time per seat. Still unread: prompt again at 15 s and 45 s, then stop. Every
prompt is one line in `notify.log`.

**`talky show` output for Claude Code:**

    {"hookSpecificOutput":{"hookEventName":"<event>","additionalContext":"<messages, one per line>"}}

For `Stop`: `{"decision":"block","reason":"<messages>"}`.

Agent: Claude Fable 5.2 · architect
