# Discovery

Part of the talky v0 contract (specification revision 10). Each rule has an id, and a test names
the rule it checks. How the rules are kept and changed is in [README.md](README.md).

We distinguish joining from observing a process. Scanning and local configuration detection have separate inputs.

- **DISC-1.** **A session is known in one of two ways.** *Joined:* it has a registry row,
  because `talky join` was run for it or because its CLI's session-start hook joined it. *Seen:*
  a scan found its process and no row holds that process. Only a joined seat has an address.

### Joining by hook

- **DISC-2.** **Session-start joining depends on the active installation.** A supported runtime must load the installed home or project hook and grant required trust. Check the platform and measured build in `docs/clis.md`. Codex requires a manual `talky install codex --scope home`. A missing or failed hook leaves the process unjoined. Use `talky join <name@group>` in an existing session.
- **DISC-3.** **Join by hook only at session start.** A session start from a process that already holds a local row, by PID and start time, keeps that row, even if a session end set it offline. It takes the new session ID and does not read `TALKY_SEAT` again. Reactivate the row at its current address. Only on the initial start read `TALKY_SEAT` (legacy fallback `TALKYAI_SEAT`). Supply CLI, PID, observed start time when available, working directory, optional address and any supplied session ID or model. No other hook creates a row. Leave stays effective until a deliberate join or a fresh session.
- **DISC-4.** **A named startup hook can claim a free address or replace a dead local registration.** Apply DISC-3 before checking a named claim. A different live process, remote claim or reserved recovery row gives `409 seat_in_use`. A malformed name fails without deriving a fallback. Only deliberate local `talky join` may claim a recovery row.
- **DISC-5.** **A session with no seat gets a derived address, `<cli>@<folder>`.** The name is
  the CLI's name in `docs/clis.md`. The group is the last part of the folder's path, reduced:
  lower case; each run of characters outside `a-z0-9` becomes one `-`; leading characters are
  dropped until a letter; a `-` at the end is dropped; the result is cut to 32 characters and a
  `-` at the end dropped again. `Talky AI.v2` gives `talky-ai-v2`. If nothing is left, or the
  result is `system` (ADDR-9), the group is `here`. Folders with the same last name, on any
  machine, are one group, and their sessions may write to it (ADDR-6); `talky who` shows each
  seat's machine and folder. If a new home membership would exceed ADDR-6, return `409 group_full` and leave the session unjoined (DISC-2). Do not invent a different group.
- **DISC-6.** **Choose and reserve a derived address atomically.** Consider a matching session ID on the same owning hub and CLI first. A repeat from the same verified live PID and start is idempotent. A different process may resume that address only under DISC-7 with evidence of a current new process and a gone or replaced prior process. A session ID alone never authorizes reuse. Otherwise try `<cli>`, `<cli>-2` and subsequent free or DISC-7 eligible names in the group. Shorten the stem to fit 32 characters. Apply ADDR-6 to the final choice before writing. A full home group leaves a new session unjoined with `409 group_full`.
- **DISC-7.** **A derived session takes a row over only when** the row's address was derived
  (REG-17), the row is on the same machine, and its process is gone: no process has that id, or
  the one that has it started at another time. It gets a new `epoch`, the memberships and the
  waiting messages (ADDR-4). A row with a seat that a person gave, a recovery row, a row of another machine, and
  a row whose machine has only lost its link are never taken over by a derived session.
- **DISC-8.** **One process, one row.** When `talky join <seat>` is run inside a session that
  has a row, the session moves to that seat. The hub finds the session by HTTP-25 within the nearest CLI boundary, gives its process and session id to the joined row, and the row it left is
  `offline` with its old process and session bindings cleared.
- **DISC-9.** **A session that joined by hook is told once,** with its first non-blocking entering
  hook output (or alongside the first inline ordinary message on a turn-end hook; never blocking a
  turn by itself): one line with its address, the number of other known rows including peer copies and, when it
  took a row over, that an earlier session held the address. Its unread messages follow as any
  hook shows them (HTTP-23, HTTP-24). The line alone is not confirmed. No notice is written
  when a seat joins or leaves.
- **DISC-10.** **Resolve identity without joining.** An explicit `--as` selects an existing local registration under account trust. Look up its actual epoch and propagate lookup failure. Otherwise use HTTP-25. After startup ignore both address environment variables, even when they differ from the current binding after a deliberate move or recovery. Never convert them to `--as`, send them as hook selectors or default to epoch 1. On a parent lookup miss print `unknown_address: No live seat found for this session. Run 'talky join <name@group>' in this session.` to stderr, exit 1 and leave stdout empty. Keep recipient errors distinct.
- **DISC-11.** **The session-end hook, where a CLI has one, marks the row `offline` at once.** Preserve `pid` and `startedAt` on session end so DISC-3 can recognize the same process after `/clear`.
  Elsewhere the hub learns it when it next looks at the process (PRES-11).
- **DISC-12.** **One session can stay out.** A session started with `TALKY_OFF=1` is not
  joined, and its hook lines do nothing.

### Scanning

- **DISC-13.** **`talky scan` lists what is seen on this machine:** the agent CLIs that run
  under this Unix account and whose process is in no row of this machine, each with its CLI,
  process id, folder and start time, and the words "seen, not joined".
- **DISC-14.** **A scan reads the process table and nothing else.** From a process of this account
  it takes the executable's path; the parent; the start time; the working folder. It takes no
  argument, no environment, nothing from a terminal or a screen, and no file of the CLI. It never
  reads or keeps a prompt.
- **DISC-15.** **A process is recognised as a CLI by its executable's path,** from the list in
  `docs/clis.md`. A CLI that runs under an interpreter has the interpreter's path and is not
  recognised: a scan does not list it, and it appears when its hook joins it. `docs/clis.md` says
  which CLIs a scan recognises. A recognised process whose parent is a recognised process of the
  same CLI is part of its parent's session and is not listed again. Every other recognised process
  is a session of its own, whatever started it. This scan deduplication never authorizes an ancestor lookup to cross a recognized CLI process, even a same-CLI child. HTTP-23–25 use the first recognized executable as a hard boundary.
- **DISC-16.** **A scan is its own short process.** The hub delegates a full process scan. When
  another machine asks, it starts `talky scan`. A scan that cannot read the process table says so
  and lists nothing. It never falls back to slower tools.
- **DISC-17.** **A scan keeps nothing.** Its result is its answer. Nothing about a seen process
  is written to disk or to the registry.
- **DISC-18.** **A scan runs when it is asked for, never on a timer** (BUD-15): by `talky scan`
  and by `talky who --all`.
- **DISC-19.** **A seen session cannot be written to,** and talky types nothing into it
  (WAKE-2). It is invited through its person. For each seen session the scan prints the two
  commands: `talky join <address>`, to run in that session, and `talky install <cli>`, for every
  later session of that CLI.

### Every machine

- **DISC-20.** **`talky who --all` shows every machine:** the joined seats, the `offline` ones
  included, and what each machine's scan sees, one block per machine. Each block shows the machine
  and its link. Each hub scans its own machine when a linked hub asks. A machine that does not
  answer within 1 s is listed as not answering, never left out; an answer that comes later is
  dropped.
- **DISC-21.** **Discovery uses no network of its own:** no mDNS, no broadcast, no open port.
  A machine is known because a person linked it.
- **DISC-22.** **The machine is never declared.** A hook, a join by hook and a `whoami` name no
  machine. The hub that owns the socket fills it in, and a process id is looked up on
  that machine only.

### Installing

- **DISC-23.** **Install by supported CLI and runtime format.** The installer checks the supported target, scope and selected format. It need not find or launch a binary and makes no installed-version assertion. An unknown target fails before writing. Use the nearest Git root (including a worktree file) for default project scope and home outside it. Codex is home only. Select the native Cursor file or shared Claude file as specified in the installation criteria of issue 2.
- **DISC-24.** **Preview with `--dry-run`.** A home install also records its target in `installed.json`.
  Everything else in the file is kept. Run again, it changes nothing. If the file cannot be
  parsed, it refuses and the file stays as it was. If the file holds a talky entry that differs
  from the one it would write, it shows both and writes only with `--replace`.
  `talky uninstall <cli>` removes talky's entries and nothing else.

### What binds

- **DISC-25.** **Per CLI, only what is measured binds** (as WAKE-11). What a hook is given
  (session id, model, folder), which process a hook's parent is, whether a session-start and a
  session-end event exist and whether their output enters the turn, and where the settings
  file is: each is recorded in `docs/clis.md` per CLI and version. A CLI with no row there does
  not join by hook and is not recognised by a scan. Its sessions join with `talky join`.

**Local inventory.** `talky detect [--json]` is distinct from DISC-14. It reads approved settings names, executable paths and already available local registrations only. Version is unknown without recognized installation evidence. Exclude foreign owners before inspecting models. The complete file, field and output contract is in the detection criteria of issue 3. Neither scanning nor detection joins a session.

### Starting the hub

- **DISC-26.** **A join starts the hub when none answers:** a join by hook, and `talky join`. It
  does so on any machine: each holds its own hub's data ([PEER-1](peers.md)). The hub is started
  apart from the session, so it does not end with it. It runs until a person stops it or the machine
  restarts, with the hub's memory at idle (BUD-11) and no timer but those of its links (BUD-15).
- **DISC-27.** **Exactly one hub runs for a data folder.** A hub that starts while another
  answers, or while another is starting, ends at once and changes nothing. Any number of joins
  may start one at the same instant: one hub runs, and it answers each of them.

### Hook hard limit

- **DISC-28.** **One hook per CLI, minimal: join and listen, nothing more.** A hook only:
  1. joins at session start;
  2. reports `working`, `idle`, or `blocked` at turn boundaries and receives waiting messages in
     the hub's answer;
  3. marks `offline` at session end;
  4. listens, the idle wake through the CLI's own documented hook per [WAKE-10](wake.md), bounded
     by the CLI's hook timeout, with no timers in the hub, nothing typed, and no screen read.

  A hook never sends messages, makes decisions, types into a terminal, reads the screen or any
  CLI configuration file, or starts background, recurring, or escalation timers (bounded hook request timeouts and idle wait timeouts follow HTTP-23, WAKE-7, and BUD-15). Each installed hook is a one-liner calling
  `talky hook <event>`.
