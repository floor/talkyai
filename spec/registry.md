# The registry

Part of the talky v0 contract (specification revision 10). Each rule has an id, and a test names
the rule it checks. How the rules are kept and changed is in [README.md](README.md).

- **REG-1.** One row per seat, in the hub where the seat joined; another hub holds a copy
  ([PEER-3](peers.md)). No one writes it by hand.

| Id | Field | Content | Written by |
|---|---|---|---|
| REG-2 | `seat` | The address | join |
| REG-3 | `groups` | The home group and every joined group | join and leave |
| REG-4 | `epoch` | Positive integer increasing per local address, including after leave, rename or restart. Keep its high-water mark independently of the row. Compare only within an owner | The hub |
| REG-5 | `cli`, `cliVersion` | CLI name and optional verified version. Omission means unknown. Never infer it from a measurement table | join |
| REG-6 | `model` | The model's name, when the CLI gives it | join when supplied |
| REG-7 | `machine`, `pid`, `cwd` | Where the agent runs. `pid` is the CLI's process. `talky join` takes the process a person names with `--pid`, else the nearest of its parent processes that a scan recognises ([DISC-15](discovery.md)); if neither is found, it is refused and says to pass `--pid`. A join by hook takes the process that `docs/clis.md` gives for that CLI's hooks ([DISC-25](discovery.md)), and is refused if none is found. A row never names a process that may end with the command | join supplies PID and folder. The hub supplies its own hostname |
| REG-8 | `joinedAt`, `lastSeen` | UTC instants (MSG-8). Ignore client machine and join time. Stamp a new claim at max(now, previous known join for this address + 1 ms), retaining the high-water mark across removal | The hub |
| REG-9 | `hooksSeen` | The hook events that have really fired in this `epoch` | The seat's machine, as each fires |
| REG-10 | `wake` | `listener`, `hold` or `none`: the kind of wait that is open now ([HTTP-10](http-v0.md)) | The hub |
| REG-11 | `state`, `since`, `source`, `away` | The presence record | The seat's machine; `offline` by the hub |
| REG-17 | `via` | How the row was made: `join` (a `talky join`), `seat` (a hook, with a seat that a person gave) or `derived` (a hook, with a derived address). Every row made before this rule is `join` | The hub |
| REG-18 | `session` | Optional CLI session ID. Replace on every new claim, clearing an absent value. A verified same-process move may carry its own ID | join |
| REG-19 | `startedAt` | When the row's process started ([DISC-7](discovery.md)) | join |

- **REG-12.** **A field that can be observed is never declared.** `hooksSeen` and `wake` say what
  happened and what is open, so a row cannot promise a path the seat does not have.
- **REG-13.** **The hook line makes one request to the hub, and a second only after it has shown a
  message** ([HTTP-23 and HTTP-24](http-v0.md)). It uses system perl on one keep-alive Unix socket,
  then Bun if perl is missing or the answer is not HTTP, and it does not use `nc`. Nothing is written
  to a file between a hook and the hub.
  Each session start follows DISC-3 under BUD-20, including a repeat in the same process. A listener or turn-end hold makes its own bounded wait under WAKE-10.
- **REG-14.** **Fence a replaced registration.** For seat operations check the current local epoch. Invalidate outstanding waits and offers when a registration ends or changes. Resolve hooks against the current process even when they name a seat or session (HTTP-23/24). A stale identity cannot fetch, acknowledge, send, end or change the replacement. Explicit account operations under ADDR-10 can select a current registration. This protects against accidental reuse within one account.
- **REG-15.** **Keep offline rows and unread work** until leave or local conflict handling under PEER-27/29. There is no time-based eviction.
- **REG-16.** A group has `group` and `topic`.
