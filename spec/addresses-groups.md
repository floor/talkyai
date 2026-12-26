# Addresses and groups

Part of the talky v0 contract (specification revision 10). Each rule has an id, and a test names
the rule it checks. How the rules are kept and changed is in [README.md](README.md).

- **ADDR-1.** **A seat's address is `name@group`. A group's address is `@group`.** Each part is 1 to
  32 characters and matches `^[a-z]([a-z0-9-]{0,30}[a-z0-9])?$`, with no `--`. The hub refuses any
  other address.
- **ADDR-2.** **An address names one seat on a hub.** A process restart can retain the address. Cross-hub conflicts follow PEER-26–29.
- **ADDR-3.** **One identity, several groups.** The group in the address is the seat's home group.
  `talky join @other` adds a membership and `talky leave @other` removes it. A seat has one registry
  row, one presence and one set of receipts across all its groups, and a message to `@other` reaches
  it under its one address.
- **ADDR-4.** **A local join replaces the process for an existing local address.** It raises the epoch and keeps memberships and waiting messages. A group join changes membership only. A known foreign claim cannot be taken by joining locally (PEER-29).
- **ADDR-5.** **A message to `@group`** goes to every seat that is a member when its own hub stores
  the message ([PEER-20](peers.md)), the `offline` ones included, except the sender. With no other
  member it is accepted and has no recipient.
- **ADDR-6.** **Group writes and topic changes require membership.** A direct send needs no common membership. Each hub admits at most 1,000 owned members per group, including home memberships and offline rows. Count no peer copies. HTTP-5 and HTTP-7 return `409 group_full` before any change if the operation would add a 1,001st member. Existing membership, same-address replacement and a one-for-one rename consume no extra slot.
- **ADDR-7.** **A group has one topic line.** At most 4,096 UTF-8 bytes, no CR or LF. PEER-3 decides the winner. We show it at join and in `talky who`.
- **ADDR-8.** **Leaving without a group removes the local row.** Only explicit leave discards unread delivery for this registration. Existing receipts remain at their last stage. A later join does not revive that delivery. A conflict can retire an old name through a local rename (PEER-27/29), preserving unread delivery. Remove copies on a matching tombstone or complete snapshot (PEER-8/11). Refuse a send to an unknown address. PEER-24 governs a remote address lost in transit.
- **ADDR-9.** **`hub@system` is the hub's own address,** for the notices it writes. No seat can join
  the group `system`.
- **ADDR-10.** **v0 proves no identity.** `from` is what the session claimed at join. The socket
  belongs to one Unix account, and any process of that account may claim any address: seats are kept
  apart by the account and by ssh, not by the hub.
