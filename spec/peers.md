# Peer hubs

Part of the talky v0 contract (specification revision 10). Each rule has an id, and a test names
the rule it checks. How the rules are kept and changed is in [README.md](README.md).

Exercise the same stream with two isolated data folders and a direct `talky peer` subprocess for deterministic tests.

### Hubs

- **PEER-1.** **Every machine runs its own hub, and a seat talks only to the hub of its own
  machine,** over the local socket. Every rule a CLI sees is the same with one hub or two: the
  hooks, the wakes, the commands, the routes.
- **PEER-2.** **A hub has an id and a name.** The id is a UUID that the hub makes at its first start
  and keeps in its data folder; it never changes while the data folder lives. The name is what
  people read: the machine's host name, unless a person sets another. Every tie in these rules is
  broken by the id, never by the name. Outside its own hub a `seq` is written with the hub's id.
- **PEER-3.** **Each fact has one writer.** The registration hub owns its claim, epoch and presence. The sender's hub owns the message. Each receiving hub chooses its recipients and owns their receipts. Keep `seq` local. For topics compare `(updatedAt, hubId)` lexicographically, greatest wins. Stamp local writes at max(now, previous observed timestamp + 1 ms). Carry the original writer ID and timestamp through snapshots. Use MSG-8 timestamps and synchronized clocks. Skew can change the order of concurrent writes. Never infer causality from a wall clock.

### The link

- **PEER-4.** **Link and revoke by host or peer ID.** `talky link <host>` starts the account's batch-mode `ssh <host> talky peer`. Resolve an existing peer ID as shown by `talky links` before considering a host. Never treat an unknown UUID as a host. On either hub, `talky unlink <host>` or `talky unlink <peerId>` persists local revocation across restart for that ID and its aliases. Close the stream, stop dialing, purge its remote row copies and exclude it from new group fan-out. Direct sends to a now-unknown address fail with `unknown_address`. Keep the pinned ID, outbox, prior receipts and expectations.

  Send `error` with code `unlinked` before close when possible and refuse future inbound hellos from that ID until rearmed. On receiving `unlinked` the dialer persists an inactive link with reason `unlinked`, purges that peer's copies and stops retries across restart while retaining queued work. Revocation is local until observed. A disconnected peer may still queue under its own active enrollment.

  On an accepting-only hub `talky link <peerId>` clears local revocation without dialing. Rearm that side first, then run `talky link <host>` or `talky link <peerId>` on the dialing side to resume its configured path. Neither side can clear the other's local revocation. Ordinary rearming retains numbering unless PEER-9 recovery is required.
- **PEER-5.** **The link shows whom it reached.** `talky link` prints the other hub's id and name at
  the first answer. `talky links` shows, for each link: the host, the hub's id and name, since when,
  and the age of the last frame. A host that answers with another id than before is refused until a
  person explicitly accepts the new ID with `talky link <host>`. At the validated snapshot commit purge old-ID copies before admitting new rows, invalidate the old stream and start a fresh peer history. Preserve the old ID's queued work and expectations separately as unresolved. Never send or acknowledge them under the new ID.
- **PEER-6.** **`talky peer`, on the other side,** starts the hub there if none answers
  ([DISC-26](discovery.md)) and passes frames between ssh and that hub's socket. It does nothing
  else: no shell, no install, and a scan only as [DISC-14](discovery.md) allows. There is no port,
  no additional listener and no additional socket file.

### Wire records

- **PEER-7.** **One UTF-8 JSON object per line.** Send LF. Accept CRLF. Count at most 262,144 bytes before the delimiter, excluding its optional CR. A split delimiter may use one extra byte. Decode strictly across input chunks. Both the dialer and stdin bridge discard an unterminated EOF tail, even complete JSON. Neither guesses a record boundary. This retires the bridge exception before release.

Every frame requires `v:0` and `type` (case-sensitive string from the table). All listed fields are required unless followed by `?`. Ignore additive unknown fields after applying size checks. Reserve envelope and provenance names. The v0 control type set is closed. New unnumbered types require negotiation or a protocol change under HTTP-20. Unknown types follow PEER-10. Examples below show complete records. Each ends in LF.

| Symbol | Wire type and bounds |
|---|---|
| `S`, `B` | UTF-8 JSON string up to 4,096 bytes, JSON boolean |
| `I`, `N` | Integer in 0…9,007,199,254,740,991, or positive integer in that range respectively. Never wrap. |
| `H`, `U`, `T` | Persistent hub UUID string, canonical message UUIDv7 (MSG-1), timestamp (MSG-8). Compare UUIDs as lowercase ASCII. |
| `A`, `G` | Valid non-system seat and group strings (ADDR-1). Only hub notices can use `hub@system` as sender. |
| `Claim` | `{ownerHub:H,epoch:N,joinedAt:T,via:S}` with `via` in `join,seat,derived`. A generation is the pair of owner and local epoch for that address. |
| `Row` | Claim fields plus `seat:A,cli:S,cwd:S,groups:G[],state:S,since:T,source:S,presenceN:I,wake:S`. Nonempty CLI and folder. Groups include home, 1–100 unique. Use PRES-1–7 and REG-10 enums. Optional `machine,cliVersion,session,model` strings, `pid:I`, `startedAt:T`, `lastSeen:T`, `away:S` or null, `hooksSeen:S[]` (unique, max 1,000). Omit absent optionals. Never export a local link-down override. |
| `Message` | `{messageId:U,contextId:U,kind:S,from:A,to:A or G,text:string,sentAt:T,replyTo:U or null}` plus MSG-11 extensions. Apply MSG-4/5/7 limits in place of `S` for kind, sender and text. No `seq` or private `fromHub`. |
| `Seen` | `{cli:S,pid:N,cwd:S,startedAt:T or "",suggestedSeat:A}`. Empty start denotes unavailable. No arguments or environment. |

| `type` | Additional fields | Effect |
|---|---|---|
| `hello` | `protocol:0,hubId:H,hubName:S,numberingEpoch:S,resetFrom?:S` | First record only on admission. A terminal `error` may replace hello on refusal. ID and name are nonempty and at most 128 bytes each. Epoch fields are `"0"` or a UUID (PEER-9). |
| `row` | `row:Row` or `row:{seat:A,ownerHub:H,epoch:N,deleted:true}` | Owner must equal the sending hub. Full replacement or generation-specific removal. |
| `topic` | `group:G,topic:S,updatedAt:T,hubId:H` | ADDR-7 and PEER-3. Writer may differ from snapshot sender. |
| `message` | `n:N,fromHubId:H,message:Message` | Sender ID must match the admitted hub. `moved` is reserved and rejected in this release. |
| `recipients` | `n:N,messageId:U,seats:A[]` | Zero to 1,000 distinct recipients for the matching expectation. |
| `receipt` | `n:N,messageId:U,seat:A,event:S,at:T` | `delivered`, `notified` or `read`. Use the original `seat` and authenticate the accepting hub via the connection (RCPT-1). |
| `scan-ask` | `id:S` | Nonempty correlation ID up to 128 bytes. One in-flight scan per link. |
| `scan-answer` | `id:S,machine:S,answered:B,seen:Seen[]` | Echo that link's ID within DISC-20. At most 1,000 entries. If unavailable or oversized return `answered:false,seen:[]`. |
| `ping`, `pong` | None | PEER-14. |
| `ack` | `n:I,refused?:[{n:N,code:S}]` | Contiguous receive cursor including rejections. PEER-9/10 bound the refusal list. |
| `error` | `code:S,message:S,n?:N` | For a rejected data frame `n` names the offending frame. For `seat_taken` omit `n` and require `seat:A,ownerHub:H,winner:Claim,loser:Claim`. Other link errors omit `n`. |

```jsonl
{"v":0,"type":"hello","protocol":0,"hubId":"00000000-0000-4000-8000-000000000001","hubName":"example","numberingEpoch":"0"}
{"v":0,"type":"topic","group":"@example","topic":"Review","updatedAt":"2026-12-16T00:00:00.001Z","hubId":"00000000-0000-4000-8000-000000000001"}
{"v":0,"type":"ack","n":0}
{"v":0,"type":"recipients","n":1,"messageId":"0197a3c2-7d6e-7b1a-9c55-2f6d1e8a4b10","seats":[]}
```

The first three lines show a snapshot with no rows. The final line would answer an incoming message after synchronization. Check total encoded bytes including escapes and wrappers before admitting local state, queueing or sending. Reserve space for changing counters and flags. Reject excessive row updates and topic, reason or message sizes before mutation. Enforce group capacity of 1,000 owned members per hub at admission so a recipient result always fits. No silent truncation. Reject malformed remote snapshots without pruning.

**Owned row admission.** Before committing a join, membership change, hook event (including growth of `hooksSeen`), presence or away update, serialize the resulting complete local `row` frame with its envelope and owner. Refuse the originating HTTP-5, 7, 23, 15 or 16 operation with `413 too_large` for an oversized field, array or encoded frame over 262,144 bytes, even without links. Roll back the entire operation, preserving the old row, memberships, presence, offers, inbox and outgoing queues. A hook client prints nothing on this failure. Reserve space at admission for automatic wake and liveness updates.

- **PEER-8.** **Snapshot order is `hello → row* → topic* → ack` in each direction.** Verify version, pin, peer identity, enrollment, numbering epoch and duplicate connection choice before synchronization. A self-link, changed pin, repeat hello or unsupported protocol closes the stream. Send a diagnostic if possible. Link refusal may end setup without a sentinel. After hello, `ping` and `pong` may interleave anywhere during lazy streaming. They have no snapshot or cursor effect.

  Stage incoming rows, topics, pruning and every conflict action under the connection identity, using temporary storage if needed. The first valid ACK, including zero, ends that snapshot. Validate the entire snapshot, ACK bounds and refusal list first. In one transaction recheck the active connection and current local claim generations, recompute winners against current rows, apply the snapshot, prune only absent copies of this peer and commit cursor and conflict effects. Publish tombstones, conflict errors and notifications only after commit. On EOF before the sentinel, invalid input, supersession or rollback discard staging without changing registrations, inbox bindings, topics, outbox or conflict records. Serialize concurrent outgoing changes behind the snapshot. Start numbered output only after sending our sentinel and accepting theirs.
- **PEER-9.** **Durable data is numbered independently per direction and peer**, starting at 1 for `message`, `recipients` and `receipt` together. One writer awaits one drain at a time. Stream snapshot rows lazily and queue at most 1,048,576 bytes of control work. Overflow closes the link. At most 32 sent numbers may await cumulative confirmation. Read remaining work lazily from SQLite. Keep control progress possible at a full window.

  Persist the highest number issued to the writer (`sent_n`), distinct from the largest allocated outbox number. Record it at dispatch before the peer can acknowledge. The first ACK must lie between the durable already-retired cursor and `sent_n` inclusive. Initialize the connection's sent cursor to this accepted ACK, then advance only on that connection's dispatches. A later ACK cannot exceed this live cursor. Ignore duplicate or lower live ACKs. Validate all bounds and refusal entries before retiring any rows. Only the active connection can advance state.

  **Rollback recovery.** Never renumber automatically or skip gaps. On impossible ACK progress or irreconcilable history suspend the link, preserve remaining work and report `history_mismatch` in `talky links` and to the peer. The receiving peer suspends too. Discard frames from any earlier connection. A restored cursor of 97 against a retired cursor of 100 cannot undo the prior retirement. Reconcile or restore missing data separately. Resetting numbers cannot recreate lost data.

  A pair starts with `numberingEpoch:"0"`. On ordinary reconnect both hellos must name the same persisted epoch. After suspension, an explicit `talky link <host>` or `talky link <peerId>` on the dialing hub authorizes a reset for the pinned pair. This command is the only reset trigger. Persist one fresh UUID proposal and send it as `numberingEpoch` with `resetFrom` set to the dialer's previous epoch. Its presence marks an explicit manual reset. Retry the same proposal on interruption. When both sides can dial, use the lower hub ID as initiator (PEER-13). The accepting hub reads the dialer's hello before sending its own first frame. After checking trust and revocation, accept a manual reset only from the selected dialer, regardless of the accepting hub's current epoch. Do not require `resetFrom` to match that epoch, even after rollback past an earlier reset. Echo the agreed epoch in the accepting hello. Reject conflicting proposals. A reset never authorizes a new peer ID.

  For a new epoch, stage both directions at zero on both hubs. The snapshot ACK is zero with no earlier refusals. The zero ACK replaces the ordinary first-ACK bounds only for a newly negotiated reset. At PEER-8 commit, atomically persist the epoch, reset sent, retired and receive cursors, clear the old refusal window and renumber surviving outbound frames from 1 in original order. Preserve application results and pending expectations. Retain the reset mapping through reconnect. If only one side committed, repeat the same proposal. A side already on that epoch sends its actual cursor and resumes without resetting again. A side still on the old epoch can accept only zero for the new epoch, since it could not have sent numbered work yet. Clear the proposal on proof of mutual installation (first valid post-snapshot data or ACK in the new epoch, or an ordinary matching reconnect). Fence delayed callbacks by connection and epoch.

  Across a reset, deduplicate by message ID and immutable core fields under MSG-1. Retain the original recipient decision, including an empty result. Replay that result and current receipt state without reselecting members, reissuing notices, incrementing notification counts or delivering twice. Use the original acceptance key (RCPT-1). Replayed identical receipt events are idempotent. Scope all ACKs, errors and data numbers to the negotiated stream epoch.

  Receive in order. With cursor `k`, acknowledge duplicates at or below `k` without applying them. Hold only distinct numbers in `k+1…k+64`, closing on a larger gap. Commit each contiguous result, its durable responses and its cursor together. Publish ACKs, wakes, events and outbox work only after commit. Rollback or internal error closes without consuming the failed number.

- **PEER-10.** **Separate loss of framing from a rejected numbered record.**
  1. Close without advancing on invalid framing, UTF-8, JSON, non-object input, missing or invalid data number, failed handshake, invalid control or unknown unnumbered type. A terminal link refusal may precede hello and closes without cursor effects. An ACK or error's `n` is a reference. Never route it as numbered data or reply to an error with another error.
  2. After admission, route data and unknown types with a recoverable positive safe `n` through the same ordered queue. When contiguous, a schema, ownership, size or ID violation commits a refusal instead of application effects. Emit `error(n)` before the cumulative ACK. Codes are `bad_request`, `too_large`, `not_owner` and `id_conflict`. Continue with the next number. An over-limit line itself is a framing failure.
  3. Persist refused numbers and codes in the last 32 contiguous outcomes. Include all such pairs in each ACK, including the snapshot sentinel, omitting an empty list. This covers the full unacknowledged window even if an error was lost. Require distinct numbers in `max(1,ack.n−31)…ack.n` and a known code. On an in-range error or repeated refusal, correlate by peer and sent outbox number. For a message atomically change only that expectation to terminal `refused` with its code. Apply ACK refusals before deleting outbox rows. Ignore already-settled duplicates. Never retire data on error alone. Show the reason in `talky receipts` and end `send --wait` with nonzero status on refusal. A refused receipt or recipients report is a visible link fault, never positive delivery evidence.
  4. **Return-path rejection.** When rejecting `recipients` or `receipt`, the rejecting hub is itself the original sender. In the refusal transaction look up the admitted peer and valid `messageId` against its own pending expectation or previously selected recipient set. Record terminal failure for that peer and message even if recipient selection already settled and only read was pending. Remove it from `waitingFor`, preserve prior evidence and expose `{peerId,code}` in HTTP-14 `refused`. If correlation is impossible, persist a peer fault, expose `unresolvedPeers` on outstanding sends involving it and in `talky links`, and require explicit reconciliation. Neither case fabricates a receipt. Both interrupt affected `send --wait` calls with nonzero status, including after restart. A duplicate frame cannot create a second failure.

- **PEER-11.** **Send owned changes only.** Send complete owned rows on change. On leave or rename emit `row.deleted:true` for the old name and generation. Delete only a matching peer copy. Do not relay another owner's rows. Direct local messages stay local. Group messages, direct peer messages, recipient sets, receipts, topics and on-demand scans follow the tables above.
- **PEER-12.** **Messages and receipts wait without limit** while there is no link
  ([MSG-12](messages.md): nothing expires). Presence does not wait: rows are sent whole at each
  start of a link.
- **PEER-13.** **One stream for two hubs.** If both sides ran `talky link` and two streams have
  completed `hello`, the one dialed by the hub with the smaller id is kept and the other is closed.
- **PEER-14.** **A silent link is tested, from both sides.** A side that has received no frame for
  15 s sends `ping`; the other answers `pong` at once; any frame received is a sign of life. A side
  that has received nothing for 45 s closes the stream: the listening `talky peer` ends, which ends
  its ssh, and the dialing hub ends its own. Each then shows the other machine's seats as `offline`
  ([PRES-11](presence.md)). The dialing side tries again after 1 s, then twice as long each time, up
  to 60 s, and starts again from 1 s only after a positive ACK advances the durable retired cursor. An initial zero or repeated ACK never resets backoff. For one machine
  the ping's timer and the next try's timer never run together: that is the one timer of
  [BUD-15](budgets.md). These are the default intervals. Until a lost
  link is noticed, a send says `forwarded` and its receipt stays at sent.
- **PEER-15.** **Direct links only.** Two machines talk when one can reach the other by ssh. Two
  laptops behind two routers cannot, and a machine in the middle passes nothing on: not a message,
  not a row, not the unread messages of a seat that moved.

### Order

- **PEER-16.** **`seq` is the order at one hub.** [MSG-2](messages.md) stays true at each hub:
  nothing is ever put behind what a seat has read, so `unread`, `history --since-read` and the
  hook's `Talky-Through` ([HTTP-23](http-v0.md), [HTTP-24](http-v0.md)) work as they do with one
  hub. There is no order across hubs, and `talky history` says that a `seq` is its hub's own.
  `sentAt` is the clock of the sender's hub ([MSG-8](messages.md)); it is shown and never sorts.
- **PEER-17.** **One sending hub preserves its own order over one link.** If the same stream carries a parent followed by its reply, the receiver stores them in that order. Independent paths have no such guarantee (PEER-32).
- **PEER-18.** **Not kept: two messages written at the same moment on two machines.** Each hub
  stores its own first, so each can be the last one on one machine. No workflow may treat "first in
  the group" or "last in the group" as a fact: with two hubs there is none. Who claims a task first
  is decided by one named seat: the claims are direct messages to it, and the order in which its hub
  stored them decides. A message to the group may announce the result.
- **PEER-19.** **A message is named by its `messageId` everywhere.** Its `seq` differs on each hub.
  `replyTo` is checked by the sender's hub only, and `contextId` travels with the message
  ([MSG-3](messages.md)): the other hub may not hold the parent, for example a reply in a group to a
  direct message.

### Receipts

- **PEER-20.** **A hub's recipients are the seats whose row it owns**
  ([ADDR-5](addresses-groups.md), per hub). The sender's hub delivers to its own members and sends
  one copy of a group message to the other hub, which chooses its own when it stores it. It never
  delivers to its copy of the other hub's seat.
- **PEER-21.** **The other hub says whom it chose.** When it receives a message from a peer it sends
  one `recipients` frame with the seats it made a receipt for. The list may be empty: it still sends
  the frame, and stores no message body when the list is empty. The durable result and cursor still commit. The sender's hub then keeps receipt copies for exactly those seats.
  On replay, use the frozen accepting hub and original names even after a rename. A seat that joined the group there while the message waited is a recipient; one that left before
  it was stored is not, whatever the sender's hub believed.
- **PEER-22.** **Until then the sender's hub has an expectation, not a record.** The answer to a
  send lists the other machine's members as the sender's hub knows them, marked as that hub's to
  settle, and `talky receipts` shows "waiting for" that hub. For a direct message the expectation is
  the seat it names.
- **PEER-23.** **Changes come back as they happen.** Sent is the sender's hub
  ([RCPT-2](receipts.md)); delivered is the recipient's hub storing the message for a seat that is
  not `offline` ([RCPT-3](receipts.md)); notified and read happen on the recipient's machine. Each
  is stamped where it happens ([RCPT-10](receipts.md)). `talky receipts` and `talky send --wait` are
  answered by the sender's hub from its copy. A copy can be late; it is never wrong, since a record
  only moves forward ([RCPT-9](receipts.md)).
- **PEER-24.** **Check rate and membership once at the sender.** PEER-10 still rejects invalid frames. For an empty direct recipient result, settle the matching expectation once and write one local notice only if the original was a message. Never create a notice about a notice.

### An address claimed on two hubs

- **PEER-25.** **Epoch is local to an owner.** Compare epochs only to discard stale generations of the same claim on the same hub. Use the owner-stamped `joinedAt` of REG-8 for concurrent claims. Equal clocks are resolved by hub ID. A later timestamp alone proves no causal order.
- **PEER-26.** **Use one total order on immutable claims.** For the same address and owner keep the latest epoch. Across owners rank `join` above `seat` above `derived`. At equal rank compare `(joinedAt,ownerHub)` lexicographically. Greater wins for named claims and smaller wins for two derived claims. No PID test, link status, local clock or mutable presence enters this comparison. Liveness checks belong only to local admission. Thus two live named hooks select the same winner at both endpoints.
- **PEER-27.** **Keep losing derived registrations local.** Atomically rename to the first free legal suffix under DISC-6, preserving memberships and unread receipts. For both derived and recovery renames move only the local inbox binding. Keep the accepting hub and original receipt name unchanged. Authorize incoming receipts against the frozen recipient set and connection identity, regardless of current routing. HTTP-14 distinguishes same-name recipients by `hubId`. Use a fresh epoch, tombstone the old generation, publish the new row and give the session its DISC-9 line. Never rewrite a stored message's destination. Avoid addresses with retained receipt history. On allocation failure retain the original state and report the conflict.
- **PEER-28.** **Bind conflict evidence to both generations.** Send `seat_taken` naming the address, both complete claims and the winning `ownerHub`. The loser must match our current local claim exactly. Require a matching current winning row from its owner on the active link and recompute PEER-26 before acting. A stale report, a third-party report or a report without that row cannot remove a registration. Handle the winning row itself with the same comparison. On disagreement request a fresh snapshot by reconnecting.
- **PEER-29.** **No automatic cross-hub ownership or unread transfer in 0.0.1.** Refuse a local join for a known foreign address with `seat_in_use`. For concurrent named claims discovered after partition, fence the loser and preserve its work on its original hub. Reuse the PEER-27 local rename transaction for a recovery address, clear the old PID and session, mark the recovery row offline and require a deliberate local join there. Reject derived and named startup hooks for it with `409 seat_in_use`. Only a deliberate local join releases the reservation. Preserve every unread ID, receipt and local sequence. Keep original history immutable. No `moved` frame, un-drop or remote insertion behind a read cursor. If preservation fails, roll back and suspend the conflicting link. A PEER-9 reset changes no receipt identity. Explicit relink to a new hub ID removes old remote copies under PEER-5 so stale claims cannot block local joins. A future transfer requires transactional generation-bound receipt handoff.
- **PEER-30.** **Tell the displaced process how to recover.** Report the recovery address locally and expose it in `talky who`. A one-time local diagnostic may reach the old process only through its original CLI and process or session binding. Never return the replacement's data to that process. A person decides whether to rejoin.

### Offline, three hubs, trust

- **PEER-31.** **Queue only for active enrollments.** `talky who` shows the machine, last reported state and link-down time for a temporarily disconnected peer. `talky who --all` includes link and scan status. For known addresses on an active but disconnected link accept new sends with `push:queued`. Deliver when it returns. After local revocation or receipt of `unlinked`, PEER-4 applies instead. Unknown addresses give `404 unknown_address`.
- **PEER-32.** **A third hub compares copies by PEER-26 for its own routing only.** It may report the conflict with both claims. Without a direct link between owners neither can verify the other's generation, so neither moves, drops nor renames unread work on that report. Require manual reconciliation or a direct link. A reply can arrive before its parent on independent links. Keep local insertion order.
- **PEER-33.** **Trust is account-wide.** Peers can assert addresses, messages and receipts. Snapshots can expose folders, process IDs, session identifiers and models. Link only trusted accounts. SSH protects the stream and the hub pin detects changed identities. Neither authenticates an individual agent. The bridge exposes no general command or public listener.
