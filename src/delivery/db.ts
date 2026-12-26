import { Database } from "bun:sqlite";
import * as os from "node:os";
import { ensureDir, getPaths } from "../shared/config.ts";
import type { Message, MessageKind, ReceiptRecord, SeatRecord, SeatVia, State, WakeMode } from "../shared/types.ts";

// MSG-1 compares the sender-controlled fields for both local and peer retries.
export const sameMessage = (stored: Message, m: Partial<Message>) =>
  stored.from === m.from && stored.to === m.to && stored.text === m.text
  && stored.kind === (m.kind ?? "message") && stored.replyTo === (m.replyTo ?? null);

export interface StoredSeat extends SeatRecord {
  epoch: number;
  state: State;
  since: string;
  source: "hook" | "none" | "link";
  presenceN: number;
  ownerHub?: string;
  lastState?: string | null;
  linkDownSince?: string | null;
  reserved?: boolean;
}

export class HubDb {
  private db: Database;

  constructor(dbPath = getPaths().db) {
    ensureDir(getPaths().home);
    this.db = new Database(dbPath, { create: true });
    this.db.exec(`PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL; PRAGMA temp_store = FILE;
      PRAGMA journal_mode = WAL; BEGIN;
      CREATE TABLE IF NOT EXISTS seats ( seat TEXT PRIMARY KEY, cli TEXT NOT NULL, cli_version TEXT, model TEXT, machine TEXT, pid INTEGER, cwd TEXT NOT NULL, joined_at TEXT NOT NULL, last_seen TEXT NOT NULL, epoch INTEGER NOT NULL, groups_json TEXT NOT NULL, hooks_seen_json TEXT NOT NULL, wake TEXT NOT NULL DEFAULT 'none', away TEXT, state TEXT NOT NULL DEFAULT 'unknown', since TEXT, source TEXT NOT NULL DEFAULT 'none', presence_n INTEGER NOT NULL DEFAULT 0, via TEXT NOT NULL DEFAULT 'join', session TEXT, started_at TEXT, reserved INTEGER NOT NULL DEFAULT 0, owner_hub TEXT, last_state TEXT, link_down_since TEXT );
      CREATE TABLE IF NOT EXISTS topics (grp TEXT PRIMARY KEY, topic TEXT NOT NULL, updated_at TEXT, hub_id TEXT);
      CREATE TABLE IF NOT EXISTS seat_epoch (seat TEXT PRIMARY KEY, epoch INTEGER NOT NULL, joined_at TEXT);
      CREATE TABLE IF NOT EXISTS messages ( seq INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL UNIQUE, context_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'message', from_seat TEXT NOT NULL, to_target TEXT NOT NULL, text TEXT NOT NULL, sent_at TEXT NOT NULL, reply_to TEXT, extra_json TEXT );
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS links (host TEXT PRIMARY KEY, cmd_json TEXT NOT NULL DEFAULT '[]', peer_id TEXT, peer_name TEXT, active INTEGER NOT NULL DEFAULT 1, since TEXT, last_frame_at TEXT, error TEXT, accept_new INTEGER NOT NULL DEFAULT 0, epoch TEXT, reset_epoch TEXT, reset_from TEXT, fault TEXT);
      CREATE TABLE IF NOT EXISTS peer_outbox (peer_id TEXT NOT NULL, n INTEGER NOT NULL, frame TEXT NOT NULL, PRIMARY KEY (peer_id, n));
      CREATE TABLE IF NOT EXISTS peer_ack (peer_id TEXT PRIMARY KEY, out_n INTEGER NOT NULL DEFAULT 0, in_ack INTEGER NOT NULL DEFAULT 0, sent_n INTEGER NOT NULL DEFAULT 0, retired INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS expectations (message_id TEXT NOT NULL, peer_id TEXT NOT NULL, seat TEXT NOT NULL DEFAULT '', code TEXT, unresolved INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (message_id, peer_id));
      CREATE TABLE IF NOT EXISTS refusals (peer_id TEXT, n INTEGER, code TEXT, PRIMARY KEY(peer_id,n));
      CREATE TABLE IF NOT EXISTS decisions (message_id TEXT PRIMARY KEY, peer_id TEXT, core TEXT, seats TEXT);
      CREATE TABLE IF NOT EXISTS notifications (message_id TEXT, hub_id TEXT, seat TEXT, at TEXT, PRIMARY KEY(message_id,hub_id,seat,at));
      CREATE INDEX IF NOT EXISTS idx_messages_to_seq ON messages(to_target, seq); COMMIT;`);
    const fresh = !this.prep("SELECT 1 FROM sqlite_master WHERE name='receipts'").get();
    if (!fresh) this.tx(() => {
      for (const [table, columns] of Object.entries({
        messages: ["kind TEXT NOT NULL DEFAULT 'message'", "extra_json TEXT"],
        receipts: ["notified_last_at TEXT", "notified_count INTEGER NOT NULL DEFAULT 0", "dropped INTEGER NOT NULL DEFAULT 0"],
        seats: ["state TEXT NOT NULL DEFAULT 'unknown'", "since TEXT", "source TEXT NOT NULL DEFAULT 'none'",
          "presence_n INTEGER NOT NULL DEFAULT 0", "via TEXT NOT NULL DEFAULT 'join'", "session TEXT", "started_at TEXT",
          "reserved INTEGER NOT NULL DEFAULT 0", "owner_hub TEXT", "last_state TEXT", "link_down_since TEXT"],
        topics: ["updated_at TEXT", "hub_id TEXT"], seat_epoch: ["joined_at TEXT"],
        links: ["epoch TEXT", "reset_epoch TEXT", "reset_from TEXT", "fault TEXT"],
        peer_ack: ["sent_n INTEGER NOT NULL DEFAULT 0", "retired INTEGER NOT NULL DEFAULT 0"],
        expectations: ["code TEXT", "unresolved INTEGER NOT NULL DEFAULT 0", "settled INTEGER NOT NULL DEFAULT 0"],
      })) {
        const present = new Set(this.prep("SELECT name FROM pragma_table_info(?)").values(table).flat());
        for (const col of columns) if (!present.has(col.split(" ")[0])) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`);
      }
      this.db.exec("UPDATE seat_epoch SET joined_at=(SELECT joined_at FROM seats WHERE seats.seat=seat_epoch.seat) WHERE joined_at IS NULL");
    });
    // A receipt's original address and accepting hub never follow routing changes.
    // Only the local inbox binding moves on a conflict.
    if (!this.prep("SELECT 1 FROM pragma_table_info('receipts') WHERE name='inbox'").get()) this.tx(() => {
      if (!fresh) this.db.exec("ALTER TABLE receipts RENAME TO old_receipts");
      this.db.exec(`CREATE TABLE receipts (
        message_id TEXT NOT NULL, seat TEXT NOT NULL, seq INTEGER NOT NULL, sent_at TEXT NOT NULL,
        delivered_at TEXT, notified_at TEXT, notified_last_at TEXT, notified_count INTEGER NOT NULL DEFAULT 0,
        read_at TEXT, dropped INTEGER NOT NULL DEFAULT 0, hub_id TEXT NOT NULL, inbox TEXT,
        PRIMARY KEY(message_id,hub_id,seat))`);
      if (!fresh) {
        this.db.exec(`INSERT INTO receipts SELECT r.message_id,r.seat,r.seq,r.sent_at,r.delivered_at,r.notified_at,
          r.notified_last_at,r.notified_count,r.read_at,r.dropped,COALESCE(s.owner_hub,m.v),
          CASE WHEN COALESCE(s.owner_hub,m.v)=m.v THEN r.seat END
          FROM old_receipts r LEFT JOIN seats s ON s.seat=r.seat JOIN meta m ON m.k='hubId';
          DROP TABLE old_receipts`);
      }
      this.db.exec("CREATE INDEX idx_receipts_inbox ON receipts(inbox,read_at,seq)");
    });
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_pid_start ON seats(pid,started_at);
      CREATE INDEX IF NOT EXISTS idx_delivery ON receipts(message_id,hub_id,inbox);
      CREATE INDEX IF NOT EXISTS idx_prefix ON receipts(inbox,seq) WHERE dropped=0;
      CREATE TEMP TABLE snapshot (conn TEXT, seat TEXT, data TEXT, UNIQUE(conn,seat));
      CREATE TEMP TABLE claims (conn TEXT, seat TEXT, data TEXT, PRIMARY KEY(conn,seat));`);
  }

  hubId = "";
  onReceipt?: (messageId: string, seat: string, event: string, at: string) => void;
  onCommit?: () => void;
  onAbort?: () => void;
  prep = (sql: string) => this.db.query(sql);

  private rowToSeat = (r: Record<string, unknown>): StoredSeat => ({ seat: r.seat as string, cli: r.cli as string, cwd: r.cwd as string, cliVersion: (r.cli_version as string | null) ?? undefined, model: (r.model as string | null) ?? undefined, machine: (r.machine as string | null) ?? undefined, pid: (r.pid as number | null) ?? undefined, joinedAt: r.joined_at as string, lastSeen: r.last_seen as string, epoch: r.epoch as number, groups: JSON.parse(r.groups_json as string) as string[], hooksSeen: JSON.parse(r.hooks_seen_json as string) as string[], wake: (r.wake as WakeMode) || "none", away: (r.away as string | null) ?? null, state: ((r.state as State) || "unknown"), since: (r.since as string | null) || (r.joined_at as string), source: ((r.source as StoredSeat["source"]) || "none"), presenceN: (r.presence_n as number) ?? 0, via: ((r.via as SeatVia) || "join"), session: (r.session as string | null) ?? undefined, startedAt: (r.started_at as string | null) ?? undefined, ownerHub: (r.owner_hub as string | null) || undefined, lastState: (r.last_state as string | null) ?? null, linkDownSince: (r.link_down_since as string | null) ?? null, reserved: Number(r.reserved) ? true : undefined });

  private rowToMsg = (r: Record<string, unknown>): Message & { seq: number } => (({ seq: _sq, contextId: _cx, sentAt: _sa, ...extra }) => ({ ...extra, seq: r.seq as number, messageId: r.message_id as string, contextId: r.context_id as string, kind: ((r.kind as string) || "message") as MessageKind, from: r.from_seat as string, to: r.to_target as string, text: r.text as string, sentAt: r.sent_at as string, replyTo: (r.reply_to as string | null) ?? null }))(r.extra_json ? (JSON.parse(r.extra_json as string) as Record<string, unknown>) : {});

  upsertSeat(rec: SeatRecord & { ownerHub?: string }): StoredSeat {
    const existing = this.getSeat(rec.seat);
    const prior = this.prep("SELECT epoch,joined_at FROM seat_epoch WHERE seat=?").get(rec.seat) as { epoch:number; joined_at:string } | null;
    const epoch = Math.max(existing?.epoch ?? 0, prior?.epoch ?? 0) + 1;
    const primaryGroup = `@${rec.seat.split("@")[1]}`;
    const groups = existing?.groups?.length ? [...existing.groups] : [primaryGroup];
    groups.includes(primaryGroup) || groups.unshift(primaryGroup);
    const now = new Date().toISOString(), joined = new Date(Math.max(Date.parse(now), Date.parse(existing?.joinedAt || prior?.joined_at || "") + 1 || 0)).toISOString();
    const via: SeatVia = rec.via || "join";
    this.prep(`INSERT INTO seats (seat, cli, cli_version, model, machine, pid, cwd, joined_at, last_seen, epoch, groups_json, hooks_seen_json, wake, away, state, since, source, presence_n, via, session, started_at, owner_hub) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 'none', NULL, 'unknown', ?, 'none', 0, ?, ?, ?, ?) ON CONFLICT(seat) DO UPDATE SET cli=excluded.cli, cli_version=excluded.cli_version, model=COALESCE(excluded.model, seats.model), machine=excluded.machine, pid=excluded.pid, cwd=excluded.cwd, joined_at=excluded.joined_at, last_seen=excluded.last_seen, epoch=excluded.epoch, groups_json=excluded.groups_json, hooks_seen_json='[]', wake='none', state='unknown', since=excluded.since, source='none', presence_n=0, via=excluded.via, session=excluded.session, started_at=excluded.started_at, owner_hub=excluded.owner_hub, reserved=0`).run(rec.seat, rec.cli, rec.cliVersion ?? null, rec.model ?? null, os.hostname(), rec.pid ?? null, rec.cwd, joined, now, epoch, JSON.stringify(groups), now, via, rec.session ?? null, rec.startedAt ?? null, rec.ownerHub || this.hubId || null);
    this.prep("INSERT OR REPLACE INTO seat_epoch (seat, epoch, joined_at) VALUES (?, ?, ?)").run(rec.seat, epoch, joined);
    return this.getSeat(rec.seat)!;
  }

  private seats = (sql: string, ...args: (string | number)[]) =>
    (this.prep(sql).all(...args) as Record<string, unknown>[]).map(this.rowToSeat);
  getSeat = (seat: string) => this.seats("SELECT * FROM seats WHERE seat = ?", seat)[0] ?? null;
  localPid = (pid: number, start?: string) => this.seats(
    "SELECT * FROM seats WHERE pid=? AND owner_hub=?" + (start ? " AND started_at=?" : ""),
    pid, this.hubId, ...(start ? [start] : []));
  sessionRows = (cli: string, session: string) => this.seats("SELECT * FROM seats WHERE cli=? AND session=? AND owner_hub=?",cli,session,this.hubId);
  listSeats = () => this.seats("SELECT * FROM seats ORDER BY seat");

  deleteSeat(seat: string): void {
    this.prep(`UPDATE receipts SET dropped = 1 WHERE inbox = ? AND read_at IS NULL`).run(seat);
    this.prep(`DELETE FROM seats WHERE seat = ?`).run(seat);
  }

  changeGroup(seat: string, group: string, join: boolean) {
    const groups = new Set(this.getSeat(seat)?.groups);
    if (join) groups.add(group);
    else groups.delete(group);
    this.prep("UPDATE seats SET groups_json = ? WHERE seat = ?").run(JSON.stringify([...groups]), seat);
    return this.getSeat(seat);
  }

  getGroupMembers = (group: string) => this.seats(
    "SELECT * FROM seats WHERE EXISTS (SELECT 1 FROM json_each(groups_json) WHERE value=?) ORDER BY seat", group);

  setTopic(group: string, topic: string, now = new Date().toISOString(), writer?: string) {
    const prior = this.prep("SELECT updated_at AS at, hub_id AS hub FROM topics WHERE grp=?").get(group) as { at?: string | null; hub?: string | null } | null;
    const local = writer === undefined;
    let at = now;
    if (local && prior?.at && Date.parse(prior.at) >= Date.parse(at)) at = new Date(Date.parse(prior.at) + 1).toISOString();
    this.prep(`INSERT INTO topics (grp, topic, updated_at, hub_id) VALUES (?, ?, ?, ?) ON CONFLICT(grp) DO UPDATE SET topic=excluded.topic, updated_at=excluded.updated_at, hub_id=excluded.hub_id`)
      .run(group, topic, at, writer ?? this.hubId);
  };

  getTopic = (group: string) =>
    (this.prep("SELECT topic FROM topics WHERE grp = ?").get(group) as { topic: string } | null)?.topic ?? null;
  listTopics = (): Record<string, string> =>
    Object.fromEntries(this.prep("SELECT grp, topic FROM topics").values() as [string, string][]);

  setAway = (seat: string, away: string | null) => this.prep("UPDATE seats SET away = ? WHERE seat = ?").run(away, seat);
  setWake = (seat: string, wake: WakeMode) => this.prep("UPDATE seats SET wake = ? WHERE seat = ?").run(wake, seat);
  markOffline = (seat: string, since = new Date().toISOString(), keepProcess = false) =>
    this.prep(keepProcess
      ? "UPDATE seats SET state = 'offline', presence_n=presence_n+1, since = ?, source = 'none', wake = 'none' WHERE seat = ?"
      : "UPDATE seats SET state = 'offline', presence_n=presence_n+1, since = ?, source = 'none', wake = 'none', pid = NULL, session=NULL, started_at=NULL WHERE seat = ?").run(since, seat);

  updatePresence(seat: string, state: State | undefined, since: string | undefined, source: string | undefined, n: number | undefined, hook?: string, model?: string): void {
    const row = this.getSeat(seat);
    if (!row || (row.ownerHub && this.hubId && row.ownerHub !== this.hubId)) return;
    if (typeof n === "number" && n <= row.presenceN) return;
    const now = new Date().toISOString();
    const hooks = new Set(row.hooksSeen);
    if (hook) hooks.add(hook);
    const newer = typeof n === "number" && n > row.presenceN;
    const change = state && state !== "offline" && (typeof n !== "number" || newer);
    this.prep(`UPDATE seats SET last_seen = ?, hooks_seen_json = ?, model = COALESCE(?, model), state = ?, since = ?, source = ?, presence_n = ? WHERE seat = ?`)
      .run(now, JSON.stringify([...hooks]), model ?? null, change ? state : row.state,
        change ? since || now : row.since, change ? source || "hook" : row.source, newer ? n : change ? row.presenceN + 1 : row.presenceN, seat);
  }

  touchSeat = (seat: string, hook?: string) =>
    this.updatePresence(seat, undefined, undefined, undefined, undefined, hook);

  private msgs = (sql: string, ...args: (string | number)[]) =>
    (this.prep(sql).all(...args) as Record<string, unknown>[]).map(this.rowToMsg);
  getMessage = (id: string) => this.msgs("SELECT * FROM messages WHERE message_id = ?", id)[0] ?? null;

  insertMessage(msg: Message, extra?: Record<string, unknown>): number {
    const extraJson = extra && Object.keys(extra).length > 0 ? JSON.stringify(extra) : null;
    return Number(
      this.prep(
        `INSERT INTO messages (message_id, context_id, kind, from_seat, to_target, text, sent_at, reply_to, extra_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(msg.messageId, msg.contextId, msg.kind || "message", msg.from, msg.to, msg.text, msg.sentAt, msg.replyTo, extraJson).lastInsertRowid,
    );
  }

  upsertReceiptSent(messageId: string, seat: string, seq: number, sentAt: string, hub = this.hubId) {
    this.prep("INSERT OR IGNORE INTO receipts (message_id,seat,seq,sent_at,hub_id,inbox) VALUES (?,?,?,?,?,?)")
      .run(messageId, seat, seq, sentAt, hub, hub === this.hubId ? seat : null);
  }

  markDelivered = (id: string, seat: string, at: string) => this.mark("delivered", id, seat, at);
  markNotified = (id: string, seat: string, at: string) => this.mark("notified", id, seat, at);
  markRead = (id: string, seat: string, at: string) => this.mark("read", id, seat, at);

  mark(event: string, id: string, address: string, at: string, hub = this.hubId) {
    const local = hub === this.hubId;
    const row = this.prep(`SELECT seat,sent_at,delivered_at,read_at FROM receipts
      WHERE message_id=? AND hub_id=? AND dropped=0 AND ${local ? "inbox" : "seat"}=?`).get(id,hub,address) as
      { seat: string; sent_at: string; delivered_at: string | null; read_at: string | null } | null;
    if (!row) return false;
    const key = [id, hub, row.seat];
    if (event === "notified") {
      this.prep(`UPDATE receipts SET notified_at=COALESCE(notified_at,?),notified_last_at=?,notified_count=notified_count+1
        WHERE message_id=? AND hub_id=? AND seat=?`).run(at, at, ...key);
    } else {
      if (event === "read" ? row.read_at : row.delivered_at) return true;
      const floor = row.delivered_at || row.sent_at;
      if (at < floor) at = floor;
      this.prep(`UPDATE receipts SET delivered_at=COALESCE(delivered_at,?),read_at=COALESCE(read_at,?)
        WHERE message_id=? AND hub_id=? AND seat=?`).run(at, event === "read" ? at : null, ...key);
    }
    if (local) this.onReceipt?.(id, row.seat, event, at);
    return true;
  }

  *unread(seat: string, waiting = false) {
    const rows = this.prep(`SELECT m.* FROM receipts r JOIN messages m ON m.seq=r.seq
      WHERE r.inbox=? AND r.read_at IS NULL AND r.dropped=0 AND (?=0 OR r.notified_count<3) ORDER BY r.seq`);
    for (const row of rows.iterate(seat, Number(waiting))) yield this.rowToMsg(row as Record<string, unknown>);
  }

  getUnreadForSeat = (seat: string) => Array.from(this.unread(seat));
  unreadId = (seat: string, seq: number) =>
    (this.prep("SELECT message_id FROM receipts WHERE inbox=? AND seq=? AND read_at IS NULL AND dropped=0").get(seat,seq) as { message_id:string } | null)?.message_id;

  deliverPending(seat: string, at: string) {
    const pending = this.prep(`SELECT message_id,seq FROM receipts WHERE inbox=? AND read_at IS NULL
      AND dropped=0 AND delivered_at IS NULL AND seq>? ORDER BY seq LIMIT 1`);
    let seq = 0;
    for (;;) {
      const row = pending.get(seat,seq) as {message_id:string; seq:number} | null;
      if (!row) return;
      this.markDelivered(row.message_id,seat,at);
      seq = row.seq;
    }
  }

  countUnreadForSeat = (seat: string) =>
    (this.prep("SELECT COUNT(*) AS n FROM receipts WHERE inbox = ? AND read_at IS NULL AND dropped = 0").get(seat) as { n: number }).n;
  getHighestReadSeq = (seat: string) =>
    (this.prep(`SELECT seq FROM receipts WHERE inbox=?1 AND dropped=0 AND seq < COALESCE(
      (SELECT seq FROM receipts WHERE inbox=?1 AND dropped=0 AND read_at IS NULL ORDER BY seq LIMIT 1),
      9223372036854775807) ORDER BY seq DESC LIMIT 1`).get(seat) as {seq:number} | null)?.seq ?? 0;

  getHistory(seat: string, withAddr?: string, afterSeq = 0, limit = 100): Array<Message & { seq: number }> {
    const cap = Math.min(Math.max(1, limit), 500);
    if (withAddr && withAddr.startsWith("@")) return this.msgs(`SELECT * FROM messages WHERE to_target = ? AND seq > ? ORDER BY seq ASC LIMIT ?`, withAddr, afterSeq, cap);
    if (withAddr) return this.msgs(`SELECT * FROM messages WHERE seq > ? AND ((from_seat = ? AND to_target = ?) OR (from_seat = ? AND to_target = ?)) ORDER BY seq ASC LIMIT ?`, afterSeq, seat, withAddr, withAddr, seat, cap);
    return this.msgs(`SELECT DISTINCT m.* FROM messages m LEFT JOIN receipts r ON r.message_id = m.message_id WHERE m.seq > ? AND (m.from_seat = ? OR r.inbox = ?) ORDER BY m.seq ASC LIMIT ?`, afterSeq, seat, seat, cap);
  }

  getReceipts = (messageId: string) =>
    (this.prep(`SELECT r.message_id AS messageId, r.seat AS seat, r.seq AS seq, r.sent_at AS sentAt, r.delivered_at AS deliveredAt,
      r.notified_at AS notifiedAt, r.notified_last_at AS notifiedLastAt, COALESCE(r.notified_count,0) AS notifiedCount, r.read_at AS readAt,
      r.hub_id AS hubId FROM receipts r WHERE r.message_id=? ORDER BY r.seat,r.hub_id`).all(messageId) as ReceiptRecord[]);

  tx<T>(fn: () => T): T { const outer = !this.db.inTransaction; try { const v = this.db.transaction(fn)(); outer && this.onCommit?.(); return v; } catch (e) { outer && this.onAbort?.(); throw e; } }
  close = () => this.db.close();
}
