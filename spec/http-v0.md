# The hub's API, version 0

Part of the talky v0 contract (specification revision 10). Each rule has an id, and a test names
the rule it checks. How the rules are kept and changed is in [README.md](README.md). See
[wake.md](wake.md) (`WAKE-4`) for wait and hook output selection and [peers.md](peers.md)
(`PEER-7`–`PEER-10`) for frame limits and refusal handling.

- **HTTP-1.** HTTP/1.1 and JSON on a Unix socket, mode 0600, owned by one account. No TCP listener.
- **HTTP-2.** Every path starts with `/v0`.
- **HTTP-3.** **Classify by operation.** All calls require access to the account socket. The following table covers all routes. GET parameters use the query and POST parameters use a JSON object unless indicated. Seat authentication is an epoch check under ADDR-10.

| Class | Operations | Identity and result |
|---|---|---|
| Account lookup or registration | HTTP-4, 5, 13, 14, 25, 26 | No prior epoch. Join creates a claim. Lookup filters confer no authority. Events contain local metadata. |
| Seat | HTTP-6 through 12 and 15 through 17 | Require `seat` and `epoch`. Reject missing, foreign or mismatched rows. |
| Hook | HTTP-23, 24 | POST with query only. Verify the process on both. Only confirmation requires the issued epoch and offer token. |
| Private link administration and bridge | `GET /v0/links`, `POST /v0/links`, `POST /v0/unlink`, `GET /v0/peer/stream?conn=…`, `POST /v0/peer/frame?conn=…` | Account only, no seat epoch. List, dial or change enrollment by host or peer ID. Bridge reads a stream and posts one raw frame by connection ID (204 on success). No stable public HTTP contract for these five operations. |

Success is HTTP 200 with JSON unless specified otherwise. Array notation below describes the named object fields. An optional field can be absent. Reject HTTP bodies above 262,144 bytes before parsing.

| Id | Method and path | Body or query | Answer |
|---|---|---|---|
| HTTP-4 | `GET /v0/health` | None | `{ok:true,protocol:0,time,hubId,hubName}` |
| HTTP-5 | `POST /v0/join` | `seat,cli,pid,cwd`. Optional `cliVersion,session,startedAt,model,hook,pids`. Omit the address for a derived hook join. `join` resolves `cliVersion` from the versioned executable path first, then `--cli-version` or hook stdin `cli_version` for the matching CLI. Parent PIDs nearest first. The hub determines `via`, `machine` and `joinedAt` | `{ok:true,seat,row,epoch,topic}`. New membership at capacity fails with `409 group_full` |
| HTTP-6 | `POST /v0/leave` | Seat fields | `{ok:true}` |
| HTTP-7 | `POST /v0/groups/join`, `POST /v0/groups/leave` | `group` | `{ok:true,row,topic?}`. A new membership at capacity fails with `409 group_full` |
| HTTP-8 | `POST /v0/send` | `to,text` and optional `messageId,kind,replyTo` (defaults under MSG-1/4, absent reply is null). Reserved provenance fields (`moved`, `seq`, `sentAt`, `contextId`, `fromHub`) fail with `400 bad_request` | `{message,messageId,seq,sentAt,recipients,pendingHubs?}`. Each recipient gives `seat,state,since,source,away,receipt,push`. Remote entries are expectations. `pendingHubs` lists queued peer IDs. |
| HTTP-9 | `GET /v0/unread` | Seat fields | `{messages}` in ascending local sequence. No receipt effect |
| HTTP-10 | `GET /v0/wait` | `mode` is `listener` (default) or `hold`. `timeout` defaults to 30 seconds. Reject empty, non-numeric, non-finite, or nonpositive (`<= 0`) values and invalid modes with `bad_request`. Clamp positive finite seconds to 1–3,600. Hook clients also supply `hook,cli,pid` and any current session evidence | `{messages}` for manual waits, `{output}` for hook waits or 204. An answer marks the WAKE-4 set `notified` and holds it for 10 seconds. Never marks read |
| HTTP-11 | `POST /v0/receipt` | `messageIds` array, `event` (delivered, notified or read), optional `at`. Clients chunk large ID lists to stay below HTTP-3's 262,144-byte cap | `{ok:true}`. RCPT-5 governs read |
| HTTP-12 | `GET /v0/history` | Optional `with` seat for direct messages or group for that group, exclusive `after`, `sinceRead=1` overriding `after`, `limit` default 100 and max 500 | `{messages}` sent or received, ordered by local sequence. See HTTP-21 |
| HTTP-13 | `GET /v0/who` | Optional `seat` or `group`, `pid` + `start` (startup local-binding lookup, including offline rows), or `all=1` alone | `{seats,topics}` plus `machines` (machine, link, answered, seen) with `all=1` |
| HTTP-14 | `GET /v0/receipts/<messageId>` | None | `{messageId,receipts,waitingFor,refused?,unresolvedPeers?}`. Each receipt carries `hubId` (accepting hub) and `seat` (original name), even when unambiguous. Waiting names or IDs, terminal failures as `{peerId,code}` and unresolved peer IDs (PEER-10) |
| HTTP-15 | `POST /v0/presence` | `state`, `since`, `source`, `n`; optional `hook` (the event that fired), `model`, `gone` | From the seat's machine. The hub adds `hook` to `hooksSeen`. Returns `{ok:true}` |
| HTTP-16 | `POST /v0/away` | `reason` or `null` | `{ok:true}` |
| HTTP-17 | `POST /v0/topic` | `group`, `topic` (single line, at most 4,096 bytes; `413 too_large` when exceeded) | `{ok:true}` |
| HTTP-23 | `POST /v0/hook` | `cli,event,pid` and optional `seat,session,startedAt`. Resolve as below | Print the encoded response unchanged or return 204. A full offer supplies `Talky-Offer`, `Talky-Epoch` and `Talky-Through`. A 204 may carry `Talky-Hold: 1` for hold-based CLIs to request a bounded turn-end wait |
| HTTP-24 | `POST /v0/hook/shown` | Same identity plus `offer,epoch,through` echoed from HTTP-23 | 204. Only an exact current offer marks its IDs read |
| HTTP-25 | `GET /v0/whoami` | `pids` is a comma-separated parent chain, nearest first, at most 64 | `{seat,epoch}` for the first live local binding within the session boundary below. On miss return `404 unknown_address` |
| HTTP-26 | `GET /v0/events` | `seat` (optional filter) | Local read-only NDJSON stream (`application/x-ndjson`). Sends `{type:"ready",hubId,hubName}` immediately, then `message` (with `seat`, `messageId`, `seq`, `from`, `to`, `kind`, `state`, `wake`, `push`, `unread`, `at`) whenever a local or peer message is stored for an owned seat, and `read` (with `seat`, `unread`, `at`, optional `through`) when unread messages are marked read. Disconnects slow subscribers once 256 KiB is queued. Uses no timers ([BUD-15](budgets.md)), marks nothing `notified` or `read`, and sets no in-flight hold |

**HTTP-10 wait rules.** Only one wait may be open per registration. Its mode supplies `wake` until completion. A concurrent second wait returns 204 without disturbing the first. Apply WAKE-4 at the hub before committing the notification and hold sets together. Exclude held IDs from competing waits and hooks. Timeout, cancellation before handoff, replacement and the second wait mark nothing. Losing a committed response can leave the notification and temporary hold. Event subscriptions have neither effect. After a stream disconnect fetch `who` and `history` or `unread`. There is no event replay cursor.

Manual waits omit `hook`. A hook-driven hold passes its event name and a listener passes `hook=listener` in addition to seat and epoch. Check the same process binding as HTTP-23. Return `output` as a JSON string containing the exact bytes to print after UTF-8 encoding, including newline. The outer HTTP wrapper is outside the budget. A full hook wait offer uses the same three response headers and HTTP-24 confirmation as HTTP-23. A pointer has no confirmation headers. A missing or mismatched hook binding returns 204 without effects.

**HTTP-23–25 session boundary.** Walk from the nearest PID outward. For hooks consider the supplied PID and up to eight ancestors. For HTTP-25 inspect the supplied chain in order. Match only a current, non-offline local binding. Stop at the first DISC-15 recognized CLI process, including a same-CLI child. If it has no matching live registration, stop with no match. Never fall through to its parent. A registered interpreter process can still match by PID on the ordinary walk. An unrecognized nested interpreter is a documented limitation.

For hook calls require a matching process, CLI (`auto` permits the resolved runtime) and agreement of all explicitly supplied selectors. Check the registered start against the running process when known. A resumed session ID always requires current PID and matching start evidence. If start evidence is unavailable for a reused ID, fail closed. A name or session ID alone never suffices. On a hook miss return 204 with no effects, except that a displaced local process or session may receive its one-shot recovery hint (`PEER-30`) once without confirmation headers. HTTP-25 misses return 404. On HTTP-23 success record the event and applicable presence subject to PEER-7. End events clear offers and waits. Return data only on an eligible channel; unknown or unmeasured builds get only the fixed local pointer `Run talky unread.`. A join line or recovery hint alone carries no confirmation headers.

Give each data offer a fresh opaque UUID. Store its exact ID set, seat, process binding, epoch, highest included local sequence and 10-second expiry in memory. Suppress overlapping offers. Confirm once only after the whole print succeeds. Unknown, stale, expired, repeated or mismatched confirmations change nothing. Forget offers on replacement, leave or restart. Waiting-client receipts use HTTP-11 separately.

- **HTTP-18.** **`push` describes the immediate path.** For local recipients report `notified` for an answered wait, `in-turn` for an eligible working path, `held` for a blocked seat without a wait, otherwise `none` including notice-only delivery. Remote routing reports `forwarded` on an active link or `queued` while disconnected, including notices. Neither implies a wake.
- **HTTP-19.** **Errors** have shape `{"error":{"code":"bad_request","message":"…"}}`. Branch on status and code. Only rate limiting adds a top-level `retryAfter` in seconds.

| HTTP status | Codes and conditions |
|---|---|
| 400 | `bad_request` for malformed JSON, fields, address, ID, timeout, mode or invalid link target |
| 403 | `not_member` for group restrictions, `not_owner` for a foreign registration, `forbidden` for a disallowed link command |
| 404 | `unknown_address` for missing seat or parent match, `unknown_message` for absent reply parent, `not_found` for a missing bridge connection, `bad_request` for an unknown route or method |
| 409 | `id_conflict` for reused ID with different core fields, `notice_no_reply` for replying to a notice, `stale_epoch` for a missing or wrong generation, `seat_in_use` for an unavailable or reserved claim, `group_full` when a new membership would exceed 1,000 owned members |
| 413 | `too_large` for a size limit, including an oversized resulting owned row |
| 426 | `protocol` for an unsupported API version |
| 429 | `rate_limited` with `retryAfter` |
| 500 | `internal` for an unexpected failure |

- **HTTP-20.** **A client checks `protocol`, never the build.** Additions that an old client can
  ignore keep the number; anything else raises it and the path prefix. A hub asked for a version it
  does not serve answers `protocol`. Two hubs check it in `hello` ([PEER-8](peers.md)).
- **HTTP-21.** **Catch up after restart or disconnect.** For `talky history --since-read` send `sinceRead=1`. Use the highest contiguous read prefix of the seat's own non-dropped receipts in local sequence order. Stop before the earliest unread receipt even when a later one is read. Start at zero if no prefix exists. Apply filters and limit after choosing the cursor. Page subsequent results using `after` alone.
- **HTTP-22.** **Peer traffic uses direct SSH.** `talky peer` carries JSON lines between hubs. Only the private local bridge uses HTTP. RFC-001 is a future extraction.
