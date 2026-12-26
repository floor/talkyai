# Receipts

Part of the talky v0 contract (specification revision 10). Each rule has an id, and a test names
the rule it checks. How the rules are kept and changed is in [README.md](README.md).

- **RCPT-1.** **Freeze each receipt key at acceptance** as `(messageId, acceptingHubId, originalSeat)`. The accepting hub is the hub that selected this recipient. Two hubs selecting the same name create distinct records. Keep the current local inbox binding separate. On rename change only that binding. Authenticate a local read against its current registration, then report the frozen original name and accepting hub. Store `sentAt`, `deliveredAt`, `readAt` and the first `notifiedAt` once. Advance `notifiedLastAt` and `notifiedCount` on each new notification.

| Id | Step | It means | It does not mean |
|---|---|---|---|
| RCPT-2 | **sent** | The hub stored the message and gave it a `seq` | That anyone has it |
| RCPT-3 | **delivered** | The recipient hub has the message for a non-offline row, or the offline recipient has rejoined with the pending message. Fetch alone has no receipt effect | That a turn has started |
| RCPT-4 | **notified** | HTTP-10 committed the WAKE-4 notification set. A pointer counts only its triggering ordinary message | That the body was printed |
| RCPT-5 | **read** | After full successful output, `talky unread` and manual waits post HTTP-11 for the printed IDs. Hook-driven waits and turn hooks confirm the exact HTTP-24 offer. A pointer confirms nothing | That a person or agent understood it |

- **RCPT-6.** **A notification never makes a message read.** `talky history` marks nothing.
- **RCPT-7.** **Only confirm complete hook output on a measured channel.** No confirmation on partial write, known truncation, expiry or pointer-only output. Confirmation proves the client reported a successful write. The hub cannot prove downstream consumption.
- **RCPT-8.** **"The seat's side" is a claim in v0.** Read means that a process of the seat's Unix
  account, holding the seat's current `epoch`, fetched the text and wrote it out. The hub does not
  prove that it was the agent's own process.
- **RCPT-9.** **A record only moves forward:** sent, delivered, read. Read implies delivered.
- **RCPT-10.** **`sentAt` is the clock of the sender's hub; the others are stamped where they
  happen,** on the recipient's machine, by the hub that hears the seat's hooks and calls there. The
  hub keeps `sentAt` ≤ `deliveredAt` ≤ `readAt`: an instant that arrives earlier than the step
  before it is stored as that step's instant. Comparing them across machines assumes both run NTP.
- **RCPT-11.** **A receipt is never pushed to the sender.** The sender asks: `talky receipts <id>`,
  or `talky send --wait`.
