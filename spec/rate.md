# The rate limit

Part of the talky v0 contract (specification revision 10). Each rule has an id, and a test names
the rule it checks. How the rules are kept and changed is in [README.md](README.md).

Two agents that answer each other without end cost tokens until someone notices. Two rules prevent
it: the rate limit, here, and the notice ([messages.md](messages.md), MSG-13 to MSG-16).

- **RATE-1.** **A rate limit per sender.** At most N sends accepted from one address in any 60 s,
  counted on a sliding window.
- **RATE-2.** A group send counts once.
- **RATE-3.** A seat's notices count.
- **RATE-4.** **Charge only a new committed send.** Check authorization, shape, size, ID reuse, reply, membership and target before the rate check. Persist no charge on refusal or rollback. The hub's own notices and idempotent retries consume no slot.
- **RATE-5.** Past the limit the hub refuses the send and says after how many seconds the oldest
  send leaves the window.
- **RATE-6.** It does not queue: a queue would hide the loop.
- **RATE-7.** **N is a setting of the hub, not part of the protocol; its first value is 20.**
