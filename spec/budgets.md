# Budgets

Part of the talky v0 contract. Each rule has an id, and a test names the rule it checks.
How the rules are kept and changed is in [README.md](README.md).

- **BUD-1.** Each row is a gate. The first number is the gate; a target in brackets is advice only.
- **BUD-2.** Each measure is the median of 5 runs on the named machine, kept with the bench's
  output.
- **BUD-3.** The repository's bench fails when a gate is exceeded, and **from the milestone named in
  the row, it also fails when the row has no measure.**
- **BUD-4.** Every milestone ends on a passing bench.
- **BUD-5.** A gate changes only by a recorded revision of this specification.

| Id | Budget | Gate | Measured from |
|---|---|---|---|
| BUD-6 | CLI cold start | 30 ms | Now |
| BUD-7 | Local send acknowledged | 50 ms | Now |
| BUD-8 | Hook line, nothing unread: one request, no `bun` started | 20 ms | Now |
| BUD-9 | Hook line, with a message: both requests, no `bun` started | 20 ms | Now |
| BUD-10 | Notified, every CLI: from the hub storing the message to the answer of the seat's open wait, measured with a seat that holds a wait open | 1 s | Now |
| BUD-11 | Hub memory at idle | 40 MB (30) | Now |
| BUD-12 | Dependencies | 0 | Now |
| BUD-13 | Lines in `src/` and `hooks/`, tests excluded. `src/` is counted after Bun's transpiler has removed the layout, as non-blank lines; `hooks/` is counted as written (revised 2026-12-25 per BUD-5 from 2,500 to 3,600 for Protocol v0 rev 10/10.1 conformance, peer snapshot/replay atomicity, and backlog bounds) | 3,600 (3,400) | Now |
| BUD-14 | Read, where a prompt hook brings the message in | 5 s | M1 |
| BUD-15 | Timers running when nothing is unread | None, apart from one per linked machine: the link's ping while it is up, its next try while it is down ([PEER-14](peers.md)). A hub with no link has none | M1 |
| BUD-16 | npm package | 200 KB | M1 |
| BUD-17 | A send to `delivered` seen back at the sender's hub: the median of 5, between the two named machines over their ssh link. Proposed, not measured | 300 ms | M2 |
| BUD-18 | Memory of `talky peer` at idle, on the named machine. Proposed, not measured | 40 MB (30) | M2 |
| BUD-19 | `talky scan` on one machine, from the command's start to its end. On the Mac; a Linux machine answers a scan only once its scan is measured | 50 ms | M2 |
| BUD-20 | The join at session start | 50 ms | M2 |
| BUD-21 | A join that starts the hub, from the join's start to its answer | 100 ms | M2 |
