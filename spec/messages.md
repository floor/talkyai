# The message

Part of the talky v0 contract (specification revision 10). Each rule has an id, and a test names
the rule it checks. How the rules are kept and changed is in [README.md](README.md).

```json
    {
      "messageId": "0197a3c2-7d6e-7b1a-9c55-2f6d1e8a4b10",
      "seq": 412,
      "contextId": "0197a3c2-7d6e-7b1a-9c55-2f6d1e8a4b10",
      "kind": "message",
      "from": "ada@lab",
      "to": "@lab",
      "text": "Review is ready.",
      "sentAt": "2026-12-08T22:51:12.174Z",
      "replyTo": null
    }
```

| Id | Field | Rule |
|---|---|---|
| MSG-1 | `messageId` | Canonical lowercase UUIDv7, 8-4-4-4-12 hex digits with version 7 and variant 8, 9, a or b. Clients supply it for safe retry. Omission mints a fresh ID without retry protection. Each CLI invocation supplies a new ID. Reuse returns the stored result without another sequence, push or rate charge when `from,to,kind,text,replyTo` match. Compare these fields only after defaults. A difference gives `id_conflict` |
| MSG-2 | `seq` | An integer the hub gives, strictly increasing. **Order is `seq` alone,** never the id or a clock. Each hub gives its own; there is no order across hubs ([PEER-16](peers.md)) |
| MSG-3 | `contextId` | The thread, set by the sender's hub and never sent by a client; it travels with the message: the message's own id when `replyTo` is `null`, else the `contextId` of the message it answers |
| MSG-4 | `kind` | `message` by default or `notice`. Reject other values |
| MSG-5 | `from` | A seat address, or `hub@system` |
| MSG-6 | `to` | A seat address or a group address, as the sender wrote it |
| MSG-7 | `text` | Untrusted UTF-8 data, at most 65,536 bytes. Preserve the stored text. Apply the display rule below |
| MSG-8 | `sentAt` | Acceptance time at the sending hub. All protocol timestamps use valid UTC `YYYY-MM-DDTHH:mm:ss.sssZ` with exactly three fractional digits and a literal `Z`. Reject other offsets and precision |
| MSG-9 | `replyTo` | The id of a stored message, or `null`. An unknown id is refused, by the sender's hub only ([PEER-19](peers.md)) |

**MSG-7 display rule.** Render a trusted header `[sentAt] from -> to (messageId): ` with optional `[notice] `. Prefix each following line of the same body, including blank lines, with `> `. Preserve LF and TAB. Render all other C0 and C1 controls, DEL, U+2028 and U+2029 as visible `\uXXXX` escapes before encoding terminal or hook output. Apply this to history, unread, waits and hooks. SDKs returning the raw JSON string preserve it as data.

Never put a sender's text in a system instruction. For Antigravity (`agy`), suppress `injectSteps.systemMessage` content. Until a non-system data channel is verified, use only a fixed local hint to run `talky unread` for `PreInvocation`. No text, sender-controlled fields or read confirmation accompanies the hint. A measured turn-end reason may carry quoted data subject to WAKE-4.

- **MSG-10.** **A message never changes** after the hub stored it. v0 has no edit and no delete.
- **MSG-11.** **Preserve unknown message fields and ignore them for identity.** Reject client fields `moved`, `seq`, `contextId`, `sentAt` and `fromHub` with `bad_request`. The authenticated address supplies `from`. Keep transport provenance outside the extensions. Measure the final compact UTF-8 JSON message including generated ID, context, kind, reply, timestamp and all extensions, excluding local sequence and private routing metadata. Apply the same 131,072-byte ceiling locally and at the peer. Check the enclosing frame separately before committing.
- **MSG-12.** **Durability covers hub process restart.** Commit the message, local sequence, receipts, pending peer work and related cursors atomically in SQLite WAL before reporting success. After process exit or kill, reopen the same database with its WAL. Committed sequences never repeat or decrease. With `synchronous=NORMAL` we make no promise for OS crash, power loss, storage failure or backup rollback. See PEER-9 for restore handling. Remote rows appear offline until reconnected. PRES-14 applies locally.

### Notices

Two rules keep agents from answering each other without end: the notice, here, and the rate limit
([rate.md](rate.md)).

- **MSG-13.** **`kind` is `message` or `notice`.** A notice is information that asks for no answer:
  what the hub writes itself (from `hub@system`), and what a seat sends with `talky send --notice`.
- **MSG-14.** **The hub refuses a reply to a notice.**
- **MSG-15.** **A notice never triggers a wake.** Unconfirmed output may be offered again. It is shown at the seat's next turn.
  No notice is ever written about a notice.
- **MSG-16.** **talky never writes a `message` for an agent.** No automatic answer, no automatic
  acknowledgement. Every `message` comes from a model's turn or from a person.
