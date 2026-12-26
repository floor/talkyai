import * as os from "node:os";
import { attempt, isTimestamp as iso, isValidGroup, isValidSeat, isValidUuidv7, uuidv7 } from "../shared/config.ts";
import type { Message, SeatRecord } from "../shared/types.ts";
import { HubDb, sameMessage, type StoredSeat } from "./db.ts";

import { FRAME_LIMIT, newline, peerLines } from "./frames.ts";

type Hooks = {
  wake(seat: string): boolean;
  event?(seat: string, msg: Message, seq: number, notified: boolean): void;
  online?(row: StoredSeat): boolean;
  bind?(row: StoredSeat): void;
  drop(seat: string): void;
  note(seat: string, took: boolean): void;
  scan(): Promise<{ answered: boolean; seen: unknown[] }>;
};
type Conn = {
  id: string;
  role: "dial" | "accept";
  host: string | null;
  peerId: string;
  peerName: string;
  closed: boolean;
  helloSent: boolean;
  helloDone: boolean;
  scanning: boolean;
  lastRx: number;
  snap: boolean | null;
  topicsStarted?: boolean;
  touched?: number;
  epoch?: string;
  reset?: boolean;
  replaced?: string;
  scan?: Promise<unknown>;
  urgent?: string[];
  buf: string[];
  buffered: number;
  sending?: boolean;
  sent: number;
  snapshot?: Generator<string>;
  send?: (line: string) => Promise<void>;
  closeStream?: () => void;
  helloWait?: () => void;
};
type Frame = Record<string, any>;
const CONTROL_BYTES = 1 << 20;
const WINDOW = 32;
export class PeerEngine {
  declare hubId: string;
  declare hubName: string;
  declare db: HubDb;
  declare hooks: Hooks;
  private effects: (() => void)[] = [];
  st = { conns: new Map<string, Conn>(), timers: new Map<string, ReturnType<typeof setTimeout>>(), holds: new Map<string, Map<number, Frame>>(), backoff: new Map<string, number>(), retryAt: new Map<string, number>(), held: new Set<string>(), lost: new Map<string, { text: string; cli?: string }>(), scanWait: new Map<string, (v: Frame | null) => void>(), out: new Set<string>() };
  constructor(db: HubDb, hooks: Hooks) {
    this.db = db;
    this.hooks = hooks;
    this.db.tx(() => {
      const cur = this.db.prep(`SELECT v FROM meta WHERE k='hubId'`).get() as { v: string } | null;
      this.hubId = cur?.v || crypto.randomUUID(), cur || this.db.prep(`INSERT INTO meta (k, v) VALUES ('hubId', ?)`).run(this.hubId);
      this.hubName = process.env.TALKY_HUB_NAME || os.hostname(), this.db.hubId = this.hubId;
      this.db.prep(`UPDATE seats SET state=CASE WHEN state='offline' THEN 'offline' ELSE 'unknown' END, source='none', wake='none', presence_n=presence_n+1 WHERE owner_hub IS NULL OR owner_hub=?`).run(this.hubId);
      this.db.prep(`UPDATE seats SET owner_hub=? WHERE owner_hub IS NULL`).run(this.hubId);
      ((now) => this.db.prep(`UPDATE seats SET last_state=CASE WHEN source='link' THEN last_state ELSE state END, link_down_since=COALESCE(link_down_since, ?), state='offline', source='link', since=? WHERE owner_hub IS NOT NULL AND owner_hub!=?`).run(now, now, this.hubId))(new Date().toISOString());
    });
    this.db.onReceipt = (id, seat, event, at) => this.receiptOut(id, seat, event, at);
    this.db.onCommit = () => {
      for (const effect of this.effects.splice(0)) effect();
      this.st.out.forEach((id) => this.flushOut(this.live(id)));
      this.st.out.clear();
    };
    this.db.onAbort = () => { this.effects.length = 0; this.st.out.clear(); };
  }
  envMs = (name: string, dflt: number) => ((n) => Number.isFinite(n) && n > 0 ? n : dflt)(Number(process.env[name] || ""));
  owns = (row?: { ownerHub?: string } | null) => !!row && (!row.ownerHub || row.ownerHub === this.hubId);
  timerCount = () => this.st.timers.size;
  later = (aAt: string, aHub: string, bAt: string, bHub: string) => aAt > bAt || (aAt === bAt && aHub > bHub);
  linkRow = (host: string | null) => host ? this.db.prep(`SELECT * FROM links WHERE host=?`).get(host) as any : null;
  live = (peerId: string) => [...this.st.conns.values()].find((c) => !c.closed && c.peerId === peerId);
  peerIds = () => (this.db.prep(`SELECT DISTINCT peer_id AS id FROM links WHERE active=1 AND peer_id IS NOT NULL`).all() as any[]).map((r) => String(r.id));
  // Link activity is diagnostic. Durable send/receive cursors advance independently.
  private touch(c: Conn) {
    const now = Date.now();
    if (!c.host || now - (c.touched ?? 0) < 1000) return;
    this.db.prep("UPDATE links SET last_frame_at=? WHERE host=?").run(new Date(now).toISOString(), c.host);
    c.touched = now;
  }
  inAck = (peerId: string) => ((this.db.prep(`SELECT in_ack AS n FROM peer_ack WHERE peer_id=?`).get(peerId) as any)?.n) || 0;
  setInAck = (peerId: string, n: number) => this.db.prep(`INSERT INTO peer_ack (peer_id, out_n, in_ack) VALUES (?, 0, ?) ON CONFLICT(peer_id) DO UPDATE SET in_ack=?`).run(peerId, n, n);
  nextN(peerId: string) {
    const { n } = this.db.prep(`INSERT INTO peer_ack(peer_id,out_n) VALUES (?,1)
      ON CONFLICT(peer_id) DO UPDATE SET out_n=out_n+1 RETURNING out_n AS n`).get(peerId) as { n: number };
    if (!Number.isSafeInteger(n)) throw new Error("numbering overflow");
    return n;
  }
  strip = (m: any) => (({ seq, ...rest }) => rest)(m || {});
  ownedSeat = (name: string, from: string) => ((row) => row && this.owns(row) && name !== from ? row : null)(name ? this.db.getSeat(name) : null);
  validSeat = (s: unknown): s is string => typeof s === "string" && isValidSeat(s) && !this.sys(s);
  wins(cur: StoredSeat, ch: StoredSeat) {
    const rank = (via?: string) => via === "seat" ? 2 : via === "derived" ? 1 : 3;
    const curOwner = cur.ownerHub || this.hubId;
    const chOwner = ch.ownerHub || this.hubId;
    if (curOwner === chOwner) return ch.epoch > cur.epoch;
    const curRank = rank(cur.via);
    const chRank = rank(ch.via);
    if (curRank !== chRank) return chRank > curRank;
    const chLater = this.later(ch.joinedAt, chOwner, cur.joinedAt, curOwner);
    return curRank === 1 ? !chLater : chLater;
  }


  private broadcast(frame: Frame) {
    for (const c of this.st.conns.values()) if (c.peerId) this.emit(c, frame);
  }
  syncSeat(seat: string, row = this.db.getSeat(seat)) {
    if (this.owns(row)) this.broadcast({ v: 0, type: "row", row });
  }
  tombstone(seat: string, epoch: number) {
    this.broadcast({ v: 0, type: "row", row: { seat, ownerHub: this.hubId, epoch, deleted: true } });
  }
  syncTopic(group: string) {
    const topic = this.db.prep("SELECT topic, updated_at AS updatedAt, hub_id AS hubId FROM topics WHERE grp=?").get(group);
    if (topic) this.broadcast({ v: 0, type: "topic", group, ...topic });
  }
  takeLost(cli: string, session: string, pid: string, canShow: (cli: string) => boolean) {
    if (!cli || (!session && !pid)) return null;
    for (const [key, note] of this.st.lost) {
      if (!note.cli || (cli !== "auto" && cli !== note.cli) || !canShow(note.cli)) continue;
      if (key !== (session ? `s:${note.cli}:${session}` : `p:${note.cli}:${pid}`)) continue;
      for (const [alias, item] of this.st.lost) if (note === item) this.st.lost.delete(alias);
      return { text: note.text, cli: note.cli };
    }
    return null;
  }

  waiting = (messageId: string) => (this.db.prep(`SELECT e.peer_id AS id, MAX(NULLIF(l.peer_name,'')) AS n FROM expectations e LEFT JOIN links l ON l.peer_id=e.peer_id WHERE e.message_id=? AND e.settled=0 AND e.code IS NULL AND COALESCE(e.unresolved,0)=0 GROUP BY e.peer_id ORDER BY e.peer_id`).all(messageId) as any[]).map((r) => String(r.n || r.id));
  forward = (msg: Message, remote: StoredSeat[], group: boolean) => ((targets) => (targets.forEach((peerId) => (this.enqueue(peerId, { v: 0, type: "message", fromHubId: this.hubId, message: this.strip(msg) }), this.db.prep(`INSERT OR IGNORE INTO expectations (message_id, peer_id, seat) VALUES (?,?,?)`).run(msg.messageId, peerId, ""))), { pendingHubs: targets.filter((id) => !this.live(id)), recipients: remote.map((s) => ({ seat: s.seat, state: s.source === "link" ? "offline" : s.state, since: s.since, source: s.source, away: s.away ?? null, receipt: "sent", push: this.live(s.ownerHub || "") ? "forwarded" : "queued" })) }))([...new Set(group ? this.peerIds() : remote.map((s) => s.ownerHub || "").filter(Boolean))]);
  connFor = (id: string, role: Conn["role"], host: string | null) => this.st.conns.get(id) || (this.st.conns.set(id, { id, role, host, peerId: "", peerName: "", closed: false, helloSent: false, helloDone: false, scanning: false, lastRx: Date.now(), buf: [], buffered: 0, sent: 0, snap: null }), this.st.conns.get(id)!);
  sys = (s: string) => s === "@system" || s.endsWith("@system");
  rowOk(row: Frame) {
    const field = (x: unknown) => typeof x === "string" && Buffer.byteLength(x) <= 4096;
    const unique = (xs: unknown, limit: number) => Array.isArray(xs) && xs.length <= limit && new Set(xs).size === xs.length;
    return this.validSeat(row.seat) && unique(row.groups, 100) && row.groups.includes("@" + row.seat.split("@")[1])
      && row.groups.every((g: string) => field(g) && isValidGroup(g) && !this.sys(g))
      && (row.hooksSeen === undefined || unique(row.hooksSeen, 1000) && row.hooksSeen.every(field))
      && ["join","seat","derived"].includes(row.via) && !!row.cli && field(row.cli) && !!row.cwd && field(row.cwd)
      && ["away","model","machine","session","cliVersion"].every(k => row[k] == null || field(row[k]))
      && ["unknown","working","idle","blocked","offline"].includes(row.state)
      && ["none","hook"].includes(row.source) && ["none","listener","hold"].includes(row.wake)
      && (row.pid == null || Number.isSafeInteger(row.pid) && row.pid >= 0)
      && Number.isSafeInteger(row.epoch) && row.epoch > 0 && Number.isSafeInteger(row.presenceN) && row.presenceN >= 0
      && iso(row.joinedAt) && iso(row.since) && (!row.lastSeen || iso(row.lastSeen)) && (!row.startedAt || iso(row.startedAt));
  }

  rowFits(row: StoredSeat) {
    const reserved = { ...row, ownerHub: this.hubId, wake: "listener", state: "working", presenceN: Number.MAX_SAFE_INTEGER };
    return this.rowOk(row) && Buffer.byteLength(JSON.stringify({ v: 0, type: "row", row: reserved })) <= FRAME_LIMIT;
  }

  badHost = (host: string) => !host || host.startsWith("-") || /[\u0000-\u001f\u007f\s]/.test(host);
  badCmd = (cmd?: unknown) => cmd != null && !(Array.isArray(cmd) && cmd.length > 0 && cmd.every((x) => typeof x === "string"));
  allowCmd = (host: string, cmd: string[]) => process.env.TALKY_ALLOW_LINK_CMD === "1" || (cmd.length === 7 && ["ssh", "-o", "BatchMode=yes", "--", host, "talky", "peer"].every((part, i) => cmd[i] === part)) || (this.st.held.add(host), this.db.prep(`UPDATE links SET error=? WHERE host=?`).run("forbidden", host), false);
  hello(c: Conn) {
    if (c.helloSent) return;
    c.helloSent = true;
    const row = c.host ? this.linkRow(c.host) : null;
    const numberingEpoch = String(c.epoch || row?.reset_epoch || row?.epoch || "0");
    const frame: Frame = { v: 0, type: "hello", protocol: 0, hubId: this.hubId, hubName: this.hubName, numberingEpoch };
    if (c.role === "dial" && row?.reset_epoch && row.reset_from) frame.resetFrom = row.reset_from;
    this.emit(c, frame);
  }


  // Numbered frames always wait on disk. A saturated control channel reconnects
  // through the normal backoff path and rebuilds its presence snapshot.
  emit(c: Conn, frame: Frame) {
    if (c.closed) return;
    const line = JSON.stringify(frame);
    c.buffered = (c.buffered || 0) + Buffer.byteLength(line);
    if (c.buffered > CONTROL_BYTES) return this.close(c, "hold");
    if (frame.type === "pong" || frame.type === "ping") (c.urgent ??= []).push(line);
    else c.buf.push(line);
    this.flushOut(c);
  }

  stream(id: string, signal: AbortSignal) {
    const conn = this.connFor(id, "accept", null), stream = new TransformStream<Uint8Array>();
    const writer = stream.writable.getWriter(), abort = () => this.close(conn, "abort");
    conn.send = (line) => writer.write(Buffer.from(line));
    conn.closeStream = () => void writer.close().catch(() => {});
    writer.closed.catch(abort);
    // Flush private HTTP headers without putting a premature hello on SSH.
    void writer.write(Buffer.from(newline)).catch(abort);
    this.arm(conn);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    return new Response(stream.readable, { headers: { "Content-Type": "application/x-ndjson" } });
  }
  frame(id: string, text: string) {
    const c = this.st.conns.get(id);
    if (!c || c.closed) return false;
    this.ingest(c, text);
    return true;
  }

  async linkHost({ host: target, cmd }: { host?: string; cmd?: string[] }) {
    const host = typeof target === "string" ? target : "";
    const failed = { host, peerId: null as string | null, peerName: null as string | null, connected: false, dial: true };
    if (this.badCmd(cmd)) return { ...failed, bad: true, error: "bad cmd" };
    if (cmd != null && process.env.TALKY_ALLOW_LINK_CMD !== "1") return { ...failed, forbidden: true, error: "forbidden" };
    if (this.isUuid(host)) {
      const row = this.db.prep("SELECT * FROM links WHERE peer_id=? ORDER BY length(cmd_json) DESC").get(host) as any;
      if (!row) return { ...failed, bad: true, error: "unknown peer", dial: false };
      return this.rearm(row);
    }
    if (this.badHost(host)) return { ...failed, bad: true, error: "bad host" };
    const prior = this.linkRow(host);
    if (prior && !this.storedCmd(prior)) return this.rearm(prior);
    const command = cmd ?? this.storedCmd(prior) ?? ["ssh", "-o", "BatchMode=yes", "--", host, "talky", "peer"];
    return this.dialHost(host, command);
  }

  unlink({ host = "" }: { host?: string }) {
    const peer = this.linkRow(host)?.peer_id || (this.isUuid(host) ? host : "");
    const pending = peer && this.live(peer)?.host;
    this.disable(pending && !this.linkRow(pending)?.peer_id ? pending : host, peer, "unlinked", true);
    return { ok: true };
  }

  private disable(host: string, peer: string, reason: string, notify: boolean) {
    const aliases = this.db.prep("SELECT host FROM links WHERE host=? OR peer_id=?").values(host, peer) as [string][];
    this.db.tx(() => {
      if (peer && host === `peer:${peer}` && !this.linkRow(host))
        this.db.prep("INSERT INTO links(host,peer_id,active,error) VALUES (?,?,0,?)").run(host,peer,reason);
      this.db.prep(`UPDATE links SET active=0,error=?,accept_new=0,peer_id=COALESCE(peer_id,NULLIF(?, ''))
        WHERE host=? OR peer_id=?`).run(reason, peer, host, peer);
      if (peer && reason === "unlinked") this.db.prep("DELETE FROM seats WHERE owner_hub=?").run(peer);
    });
    for (const [alias] of aliases) {
      this.st.held.add(alias);
      const key = "h:" + alias;
      clearTimeout(this.st.timers.get(key));
      this.st.timers.delete(key);
    }
    for (const c of [...this.st.conns.values()]) {
      if (c.host !== host && (!peer || c.peerId !== peer) && !aliases.some(([h]) => c.host === h)) continue;
      if (notify && !c.sending) this.emit(c, { v: 0, type: "error", code: reason, message: reason });
      this.close(c, reason);
    }
  }

  links = () => ({ hubId: this.hubId, hubName: this.hubName, links: (this.db.prep(`SELECT * FROM links ORDER BY host`).all() as any[]).map((r) => ({ host: r.host, peerId: r.peer_id, peerName: r.peer_name, active: !!r.active, connected: !!(r.peer_id && this.live(r.peer_id)), since: r.since, lastFrameAt: r.last_frame_at, error: r.error || r.fault, dial: Boolean(r.cmd_json && r.cmd_json !== "[]"), pendingCount: r.peer_id ? ((this.db.prep(`SELECT COUNT(*) AS n FROM peer_outbox WHERE peer_id=?`).get(r.peer_id) as any)?.n ?? 0) : 0 })) });
  resume = () => (this.db.prep(`SELECT host, cmd_json FROM links WHERE active=1 AND cmd_json NOT IN ('', '[]')`).all() as any[]).forEach((r) => this.st.held.has(r.host) || attempt(() => this.spawn(r.host, JSON.parse(r.cmd_json))));
  closeAll = () => (this.st.timers.forEach((t) => clearTimeout(t)), this.st.timers.clear(), [...this.st.conns.values()].forEach((c) => this.close(c, "stop")));
  askScans = () => Promise.all(this.peerIds().map(peer => {
    const c = this.live(peer);
    if (!c || c.snap) {
      const link = this.db.prep("SELECT peer_name,host FROM links WHERE peer_id=? AND active=1").get(peer) as Frame;
      return { machine: link.peer_name || peer, link: link.host, answered: false, seen: [] };
    }
    if (c.scan) return c.scan;
    const id = crypto.randomUUID();
    return c.scan = new Promise((resolve) => {
      const timer = setTimeout(() => { this.st.scanWait.delete(c.id + id); resolve(null); }, 1000);
      this.st.scanWait.set(c.id + id, (v) => { clearTimeout(timer); this.st.scanWait.delete(c.id + id); resolve(v); });
      this.emit(c, { v: 0, type: "scan-ask", id });
    }).then((ans: any) => ({ machine: ans?.machine || c.peerName || c.peerId, link: c.host || c.peerId, answered: !!ans, seen: ans?.seen || [] })).finally(() => { c.scan = undefined; });
  }));
  armDials = (peerId: string) => peerId && (this.db.prep(`SELECT host FROM links WHERE peer_id=? AND active=1 AND cmd_json NOT IN ('', '[]')`).all(peerId) as any[]).forEach((r) => this.st.held.has(r.host) || this.st.timers.has(`h:${r.host}`) || (this.st.retryAt.set(r.host, Date.now() + (this.st.backoff.get(r.host) || this.envMs("TALKY_PEER_BACKOFF_MS", 1000))), this.armHost(r.host)));
  spawn(host: string, cmd: string[]) {
    const existing = [...this.st.conns.values()].find((c) => c.host === host && c.role === "dial");
    if (existing || !this.allowCmd(host, cmd)) return existing;
    const proc = Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const conn = this.connFor(crypto.randomUUID(), "dial", host);
    conn.closeStream = () => proc.kill();
    conn.send = async (line) => {
      await proc.stdin.write(line);
      await proc.stdin.flush();
    };
    void this.readProc(conn, proc.stdout);
    this.hello(conn);
    this.arm(conn);
    return conn;
  }

  async readProc(c: Conn, stream: ReadableStream<Uint8Array>) {
    try {
      for await (const line of peerLines(stream)) {
        if (c.closed) break;
        this.ingest(c, line);
      }
    } catch (e) {
      attempt(() => c.peerId && this.emit(c, { v: 0, type: "error", code: "internal", message: (e as Error)?.message || "internal" }));
    } finally {
      this.close(c, "eof");
    }
  }
  ingest(c: Conn, line: string) {
    if (c.closed || this.st.conns.get(c.id) !== c) return;
    try {
      this.receive(c, line);
    } catch (error) {
      if (error instanceof Error && error.message === "conflict") return this.disable(c.host!, c.peerId, "suspended", false);
      this.close(c, "eof");
      throw error;
    }
  }

  private receive(c: Conn, line: string) {
    c.lastRx = Date.now();
    this.touch(c);
    const f = attempt(() => JSON.parse(line) as Frame);
    if (!f || f.v !== 0 || typeof f.type !== "string" || Buffer.byteLength(line) > FRAME_LIMIT) return this.close(c, "protocol");
    if (f.type === "hello") return this.onHello(c, f);
    if (f.type === "error" && [f.code,f.message].some(v => typeof v !== "string" || Buffer.byteLength(v) > 4096))
      return this.close(c, "protocol");
    if (f.type === "error" && f.n === undefined && ["unlinked","history_mismatch"].includes(f.code)) {
      const peer = c.peerId || this.linkRow(c.host)?.peer_id || "";
      this.disable(c.host || "", peer, f.code, false);
      return this.close(c, f.code);
    }
    if (!c.peerId || this.live(c.peerId) !== c) return this.close(c, "protocol");
    if (c.snap && !["ping","pong","row","topic","ack"].includes(f.type)) return this.close(c, "protocol");
    if (["message","recipients","receipt"].includes(f.type) || !Object.hasOwn(this.handlers, f.type)) return this.queueN(c, f);
    this.apply(c, f);
  }

  queueN(c: Conn, f: Frame) {
    if (!Number.isSafeInteger(f.n) || f.n < 1) return this.close(c, "protocol");
    const ack = this.inAck(c.peerId), bag = this.st.holds.get(c.peerId) ?? new Map<number, Frame>();
    if (f.n <= ack) return this.emit(c, this.ackFrame(c.peerId, ack));
    if (f.n > ack + 64 || (bag.size >= 64 && !bag.has(f.n))) return this.close(c, "hold");
    if (!bag.has(f.n)) bag.set(f.n, f);
    this.st.holds.set(c.peerId, bag);
    for (let n = ack + 1; bag.has(n) && !c.closed; n++) {
      const frame = bag.get(n)!;
      const notify = this.db.tx(() => {
        const afterCommit = frame.type === "message" ? this.onMessage(c, frame)
          : frame.type === "recipients" || frame.type === "receipt" ? this.apply(c, frame)
          : this.refuse(c, frame, `unknown ${frame.type}`);
        this.setInAck(c.peerId, n);
        this.db.prep("DELETE FROM refusals WHERE peer_id=? AND n<=?").run(c.peerId, n-WINDOW);
        this.confirmEpoch(c);
        return afterCommit;
      });
      bag.delete(n);
      notify?.();
      this.emit(c, this.ackFrame(c.peerId, n));
    }
  }


  // The first ACK also ends the remote snapshot. A positive ACK that advances
  // the retired cursor is the only event that clears reconnect backoff.
  onAck(c: Conn, f: Frame) {
    const ackRow = this.db.prep("SELECT sent_n AS sentN, retired FROM peer_ack WHERE peer_id=?").get(c.peerId) as { sentN?: number; retired?: number } | null;
    const sentN = Number(ackRow?.sentN) || 0;
    const retired = Number(ackRow?.retired) || 0;
    const first = !!c.snap;
    if (!Number.isSafeInteger(f.n) || f.n < 0 || !this.refusedOk(f.n, f.refused)) return this.close(c, "protocol");
    const impossible = c.reset ? f.n !== 0 : first ? f.n < retired || f.n > sentN : f.n > c.sent;
    if (impossible) return this.disable(c.host!, c.peerId, "history_mismatch", true);
    if (!first && f.n <= retired) return this.confirmEpoch(c);
    this.db.tx(() => {
      if (first) {
        this.install(c);
        for (const { seat, data } of this.db.prep("SELECT seat,data FROM snapshot WHERE conn=? ORDER BY rowid").iterate(c.id) as Iterable<Frame>) {
          if (seat) this.commitRow(c, JSON.parse(data));
          else this.commitTopic(c, JSON.parse(data));
        }
        this.db.prep(`DELETE FROM seats WHERE owner_hub=? AND NOT EXISTS
          (SELECT 1 FROM snapshot WHERE conn=? AND snapshot.seat=seats.seat)`).run(c.peerId,c.id);
        this.db.prep("DELETE FROM snapshot WHERE conn=?").run(c.id);
      } else this.confirmEpoch(c);
      this.applyRefused(c, f);
      this.db.prep("DELETE FROM peer_outbox WHERE peer_id=? AND n<=?").run(c.peerId, f.n);
      this.db.prep("UPDATE peer_ack SET retired=? WHERE peer_id=?").run(f.n, c.peerId);
    });
    if (first) {
      c.sent = f.n;
      c.snap = null;
      c.reset = false;
      c.helloWait?.();
    }
    if (f.n > retired) {
      for (const [host] of this.db.prep("SELECT host FROM links WHERE peer_id=?").values(c.peerId) as [string][])
        this.st.backoff.set(host, 0);
    }
    this.flushOut(c);
  }

  private confirmEpoch(c: Conn) {
    this.db.prep("UPDATE links SET reset_epoch=NULL,reset_from=NULL WHERE peer_id=? AND reset_epoch=? AND epoch=?").run(c.peerId, c.epoch!, c.epoch!);
  }

  private handlers: Record<string, (c: Conn, f: Frame) => void> = {
    ack: (c, f) => this.onAck(c, f),
    ping: (c) => this.emit(c, { v: 0, type: "pong" }),
    pong: () => {},
    row: (c, f) => this.onRow(c, f),
    topic: (c, f) => this.onTopic(c, f),
    recipients: (c, f) => this.onRecipients(c, f),
    receipt: (c, f) => this.onReceipt(c, f),
    "scan-ask": (c, f) => this.onScan(c, f),
    "scan-answer": (c, f) => this.st.scanWait.get(c.id + f.id)?.(this.scanOk(f) ? f : null),
    error: (c, f) => {
      if (f.n === undefined) {
        if (f.code === "seat_taken") this.onSeatTaken(c, f);
        return;
      }
      if (!Number.isSafeInteger(f.n) || f.n < 1) return this.close(c, "protocol");
      if (f.n <= c.sent && this.refusedOk(f.n, [f])) this.db.tx(() => this.applyRefused(c, { refused: [f] }));
    },
  };
  apply = (c: Conn, f: Frame) => Object.hasOwn(this.handlers, f.type)
    ? this.handlers[f.type](c, f) : this.close(c, "protocol");

  onHello(c: Conn, f: Frame) {
    if (c.helloDone) return this.close(c, "protocol");
    c.helloDone = true;
    const { protocol, hubId: id, hubName: name } = f;
    const host = c.host || `peer:${id}`;
    const row = this.linkRow(host);
    const changed = row?.peer_id && row.peer_id !== id;
    const known = typeof id === "string" && this.db.prep("SELECT * FROM links WHERE peer_id=? ORDER BY length(cmd_json) DESC").get(id) as any;
    const epoch = f.numberingEpoch;
    const validEpoch = (x: unknown) => x === "0" || typeof x === "string" && this.isUuid(x);
    const manual = f.resetFrom !== undefined;
    const revoked = known && !known.active && known.error !== "history_mismatch";
    const error = protocol !== 0 ? "protocol"
      : !this.isUuid(id) || id === this.hubId || typeof name !== "string" || !name || Buffer.byteLength(name) > 128 || !validEpoch(epoch) ? "bad hello"
      : revoked ? "unlinked" : changed && (!row.accept_new || row.reset_epoch) ? "peer id changed" : "";
    if (error) {
      this.db.prep("INSERT INTO links (host,error,active) VALUES (?,?,0) ON CONFLICT(host) DO UPDATE SET error=excluded.error").run(host, error);
      if (error === "unlinked") this.emit(c, { v: 0, type: "error", code: error, message: error });
      this.st.held.add(host);
      return this.close(c, "protocol");
    }

    const preferred = this.hubId < id ? "dial" : "accept";
    const existing = this.live(id);
    const installed = known?.epoch || "0";
    const pending = known?.reset_epoch;
    const selected = c.role === "accept" && (!this.storedCmd(known) || preferred === "accept");
    const mismatch = manual
      ? !known || !selected || !validEpoch(f.resetFrom) || epoch === "0" || epoch === f.resetFrom || pending && pending !== epoch
      : epoch !== (pending || installed) || known?.error === "history_mismatch" && !pending;
    if (manual && existing?.snap && existing.reset && existing.epoch !== epoch) return this.close(c, "protocol");
    if (mismatch) {
      this.disable(host, id, "history_mismatch", true);
      if (!c.closed) {
        this.emit(c, { v: 0, type: "error", code: "history_mismatch", message: "history_mismatch" });
        this.close(c, "history");
      }
      return;
    }
    if (existing?.role === preferred && c.role !== preferred) {
      c.epoch = epoch;
      if (c.role === "accept") this.hello(c);
      else if (!changed && !existing.snap) this.db.prep("UPDATE links SET peer_id=?,peer_name=?,epoch=?,accept_new=0 WHERE host=?").run(id,name,epoch,host);
      return this.close(c, "dedup");
    }
    this.clearTimer(c);
    Object.assign(c, { host, peerId: id, peerName: name, epoch, reset: installed !== epoch, replaced: changed ? row.peer_id : undefined,
      snap: true });
    if (existing) this.close(existing, "dedup");
    this.st.holds.delete(id);
    this.hello(c);
    c.snapshot = this.snapshot();
    this.emit(c, this.ackFrame(id, c.reset ? 0 : this.inAck(id)));
    this.arm(c);
  }

  private install(c: Conn) {
    if (this.live(c.peerId) !== c) throw new Error("superseded");
    if (c.replaced) {
      this.db.prep("UPDATE links SET fault=NULL WHERE host=?").run(c.host!);
      const old = this.live(c.replaced);
      this.db.prep("DELETE FROM seats WHERE owner_hub=?").run(c.replaced);
      this.db.prep("UPDATE expectations SET unresolved=1 WHERE peer_id=? AND code IS NULL AND (settled=0 OR EXISTS (SELECT 1 FROM receipts WHERE message_id=expectations.message_id AND hub_id=peer_id AND read_at IS NULL))").run(c.replaced);
      this.db.prep("UPDATE links SET active=0 WHERE peer_id=?").run(c.replaced);
      if (old) this.effects.push(() => this.close(old, "dedup"));
    }
    if (c.reset) this.renumber(c.peerId);
    else if (c.role === "accept") this.confirmEpoch(c);
    this.db.prep(`INSERT INTO links (host,peer_id,peer_name,since,last_frame_at,epoch) VALUES (?1,?2,?3,?4,?4,?5)
      ON CONFLICT(host) DO UPDATE SET peer_id=excluded.peer_id,peer_name=excluded.peer_name,
      since=excluded.since,last_frame_at=excluded.last_frame_at,epoch=excluded.epoch,active=1,error=NULL,accept_new=0`)
      .run(c.host!, c.peerId, c.peerName, new Date().toISOString(), c.epoch!);
    this.db.prep("UPDATE links SET active=1,error=NULL,epoch=? WHERE peer_id=?").run(c.epoch!, c.peerId);
    this.effects.push(() => this.st.held.delete(c.host!));
  }

  *snapshot() {
    // Keyset reads release SQLite statements before awaiting the pipe.
    let after = "";
    for (;;) {
      const next = this.db.prep("SELECT seat FROM seats WHERE owner_hub=? AND seat>? ORDER BY seat LIMIT 1").get(this.hubId, after) as Frame;
      if (!next) break;
      after = next.seat;
      yield JSON.stringify({ v: 0, type: "row", row: this.db.getSeat(after) });
    }
    after = "";
    for (;;) {
      const topic = this.db.prep(`SELECT grp AS "group",topic,updated_at AS updatedAt,hub_id AS hubId FROM topics
        WHERE grp>? ORDER BY grp LIMIT 1`).get(after) as Frame;
      if (!topic) break;
      after = topic.group;
      yield JSON.stringify({ v: 0, type: "topic", ...topic, updatedAt: topic.updatedAt || new Date(0).toISOString(), hubId: topic.hubId || this.hubId });
    }
  }

  // One writer owns the cursor until the pipe drains. The oldest durable row
  // anchors the window even on reconnect, so a missing ACK also bounds replay.
  async flushOut(c?: Conn) {
    if (!c?.send || c.closed || c.sending) return;
    c.sending = true;
    try {
      while (!c.closed) {
        let line = c.urgent?.shift();
        if (line) c.buffered -= Buffer.byteLength(line);
        else line = c.snapshot?.next().value;
        if (!line && c.buf.length) {
          line = c.buf.shift()!;
          c.buffered -= Buffer.byteLength(line);
        }
        if (!line) {
          if (c.snap) break;
          const row = c.peerId && this.db.prep(`SELECT n, frame FROM peer_outbox
            WHERE peer_id=?1 AND n>?2 AND n<(SELECT MIN(n) FROM peer_outbox WHERE peer_id=?1)+?3
            ORDER BY n LIMIT 1`).get(c.peerId, c.sent, WINDOW) as { n: number; frame: string } | null;
          if (!row) break;
          c.sent = row.n;
          this.db.prep("INSERT INTO peer_ack (peer_id, sent_n) VALUES (?, ?) ON CONFLICT(peer_id) DO UPDATE SET sent_n=MAX(peer_ack.sent_n, excluded.sent_n)").run(c.peerId, row.n);
          line = row.frame;
        }
        if (Buffer.byteLength(line) > FRAME_LIMIT) return this.close(c, "oversize");
        await c.send(line + newline);
        if (!c.closed) this.touch(c);
      }
    } catch {
      this.close(c, "eof");
    } finally {
      c.sending = false;
    }
  }

  drop(seat: string) {
    this.db.prep("DELETE FROM seats WHERE seat=?").run(seat);
    this.effects.push(() => this.hooks.drop(seat));
  }

  onRow(c: Conn, frame: Frame) {
    const row = frame.row;
    if (row?.deleted !== undefined && typeof row.deleted !== "boolean") return this.close(c,"protocol");
    if (!this.validSeat(row?.seat) || row.ownerHub !== c.peerId || !Number.isSafeInteger(row.epoch) || row.epoch < 1
        || (row.deleted !== true && !this.rowOk(row))) return this.close(c, "protocol");
    if (c.snap) {
      if (row.deleted || c.topicsStarted || !this.db.prep("INSERT OR IGNORE INTO snapshot VALUES (?,?,?)")
        .run(c.id, row.seat, JSON.stringify(row)).changes) return this.close(c, "protocol");
    } else this.db.tx(() => this.commitRow(c, row));
  }

  onTopic(c: Conn, f: Frame) {
    if (typeof f.group !== "string" || !isValidGroup(f.group) || this.sys(f.group) || !this.isUuid(f.hubId)
        || typeof f.topic !== "string" || /[\r\n]/.test(f.topic) || Buffer.byteLength(f.topic) > 4096 || !iso(f.updatedAt))
      return this.close(c, "protocol");
    if (c.snap) {
      c.topicsStarted = true;
      this.db.prep("INSERT INTO snapshot VALUES (?,NULL,?)").run(c.id, JSON.stringify(f));
    }
    else this.commitTopic(c, f);
  }

  onMessage(c: Conn, f: Frame) {
    if (f.fromHubId !== c.peerId) return this.refuse(c, f, "wrong sender", "not_owner");
    if ("moved" in f) return this.refuse(c, f, "bad moved");
    const m = f.message;
    if (typeof m?.messageId !== "string" || !isValidUuidv7(m.messageId)) return this.refuse(c, f, "bad message");
    if (typeof m.text !== "string") return this.refuse(c, f, "bad text");
    if (Buffer.byteLength(m.text) > 65536 || Buffer.byteLength(JSON.stringify(m)) > 131072)
      return this.refuse(c, f, "text", "too_large");
    const { messageId, from, to, text, kind, replyTo, contextId, sentAt, seq: _, ...extra } = m;
    const group = typeof to === "string" && isValidGroup(to) && !this.sys(to);
    if ((!this.validSeat(from) && from !== "hub@system") || (!group && !this.validSeat(to))) return this.refuse(c, f, "bad address");
    if ("seq" in m || "fromHub" in m || "moved" in m || (from === "hub@system" && kind !== "notice")) return this.refuse(c, f, "bad provenance");
    if (kind !== "message" && kind !== "notice") return this.refuse(c, f, "bad kind");
    if (!iso(sentAt) || typeof contextId !== "string" || !isValidUuidv7(contextId) || (replyTo !== null && (typeof replyTo !== "string" || !isValidUuidv7(replyTo)))) return this.refuse(c, f, "bad field");
    const prior = this.db.prep("SELECT * FROM decisions WHERE message_id=?").get(messageId) as Frame | null;
    const existing = this.db.getMessage(messageId) as (Message & { fromHub?: string }) | null;
    if (prior || existing) {
      const accepted = prior ? JSON.parse(prior.core) : existing;
      if ((prior?.peer_id ?? existing?.fromHub) !== c.peerId || !sameMessage(accepted, m)) return this.refuse(c, f, "conflict", "id_conflict");
      const receipts = this.db.getReceipts(messageId);
      const seats = prior ? JSON.parse(prior.seats) : receipts.map(r => r.seat);
      this.enqueue(c.peerId, { v: 0, type: "recipients", messageId, seats });
      for (const r of receipts) {
        for (const [event, at] of [["delivered", r.deliveredAt], ["notified", r.notifiedLastAt], ["read", r.readAt]]) {
          if (at) this.receiptOut(messageId, r.seat, event!, at);
        }
      }
      return;
    }
    const direct = group ? null : this.ownedSeat(to, from);
    const targets = group ? this.db.getGroupMembers(to).filter((s) => s.seat !== from && this.owns(s)) : direct ? [direct] : [];
    const seats = targets.map((s) => s.seat);
    if (seats.length > 1000) return this.refuse(c, f, "too many recipients", "too_large");
    // Nonempty selections already have an immutable message and frozen receipt rows.
    if (!seats.length) this.db.prep("INSERT INTO decisions VALUES (?,?,?,?)")
      .run(messageId, c.peerId, JSON.stringify({ from, to, text, kind, replyTo }), "[]");
    this.enqueue(c.peerId, { v: 0, type: "recipients", messageId, seats });
    if (!targets.length) return;
    const now = new Date().toISOString();
    const msg = { messageId, from, to, text, kind: kind ?? "message", replyTo: replyTo ?? null, contextId: contextId || messageId, sentAt: sentAt || now };
    const seq = this.db.insertMessage(msg, { ...extra, fromHub: c.peerId });
    for (const target of targets) {
      const { seat } = target;
      this.db.upsertReceiptSent(messageId, seat, seq, msg.sentAt);
      if (this.online(target)) this.db.markDelivered(messageId, seat, now);
    }
    return () => targets.forEach(({ seat }) => {
      const notified = msg.kind !== "notice" && this.hooks.wake(seat);
      this.hooks.event?.(seat, msg, seq, notified);
    });
  }


  onRecipients(c: Conn, f: Frame) {
    const { messageId, seats } = f;
    if (typeof messageId !== "string" || !isValidUuidv7(messageId)) return this.refuse(c, f, "bad messageId");
    if (!Array.isArray(seats) || seats.length > 1000 || new Set(seats).size !== seats.length || !seats.every(this.validSeat))
      return this.refuse(c, f, "bad seats", seats?.length > 1000 ? "too_large" : "bad_request");
    const msg = this.db.getMessage(messageId);
    const expected = this.db.prep("SELECT * FROM expectations WHERE message_id=? AND peer_id=?").get(messageId,c.peerId) as Frame | null;
    if (!msg || !expected || (!msg.to.startsWith("@") && seats.some(s => s !== msg.to)))
      return this.refuse(c, f, "unexpected recipients", "not_owner");
    if (expected.settled) {
      const prior = this.db.getReceipts(messageId).filter(r => r.hubId === c.peerId);
      if (prior.length !== seats.length || prior.some(r => !seats.includes(r.seat))) return this.refuse(c, f, "changed recipients", "id_conflict");
      return;
    }
    this.db.prep("UPDATE expectations SET settled=1 WHERE message_id=? AND peer_id=?").run(messageId, c.peerId);
    for (const seat of seats) this.db.upsertReceiptSent(messageId, seat, msg.seq, msg.sentAt, c.peerId);
    if (!seats.length && msg.kind !== "notice" && !msg.to.startsWith("@") && this.owns(this.db.getSeat(msg.from)))
      this.notice(msg.from, `talky: ${msg.to} had no recipient`);
  }

  onReceipt(c: Conn, f: Frame) {
    const { messageId, seat, event, at } = f;
    if (typeof messageId !== "string" || !isValidUuidv7(messageId) || !this.validSeat(seat)
      || !iso(at) || !["delivered", "notified", "read"].includes(event)) return this.refuse(c, f, "bad receipt");
    const key = [messageId, c.peerId, seat];
    if (!this.db.prep("SELECT 1 FROM receipts WHERE message_id=? AND hub_id=? AND seat=?").get(...key))
      return this.refuse(c, f, "unexpected recipient", "not_owner");
    if (event === "notified" && !this.db.prep("INSERT OR IGNORE INTO notifications VALUES (?,?,?,?)").run(...key, at).changes) return;
    this.db.mark(event, messageId, seat, at, c.peerId);
  }

  private scanOk(f: Frame) {
    return f.answered === true && Array.isArray(f.seen) && f.seen.length <= 1000 && f.seen.every((s: Frame) =>
      Number.isSafeInteger(s?.pid) && s.pid > 0 && this.validSeat(s.suggestedSeat) && (s.startedAt === "" || iso(s.startedAt))
      && [s.cli,s.cwd].every(x => typeof x === "string" && Buffer.byteLength(x) <= 4096));
  }

  async onScan(c: Conn, f: Frame) {
    if (typeof f.id !== "string" || !f.id || Buffer.byteLength(f.id)>128) return this.close(c,"protocol");
    if (c.scanning) return;
    c.scanning = true;
    try {
      const scan = await this.hooks.scan().catch(() => null);
      const frame = { v: 0, type: "scan-answer", id: f.id, machine: os.hostname(), answered: true, seen: scan?.seen };
      const ok = scan && this.scanOk(scan) && Buffer.byteLength(JSON.stringify(frame)) <= FRAME_LIMIT;
      this.emit(c, ok ? frame : { ...frame, answered: false, seen: [] });
    } finally { c.scanning = false; }
  }

  private online = (row: StoredSeat) => this.hooks.online?.(row) ?? (row.state !== "offline" && row.source !== "link");
  notice = (to: string, text: string) => ((messageId, sentAt) => ((seq) => (this.db.upsertReceiptSent(messageId, to, seq, sentAt), ((row) => row && this.online(row) && this.db.markDelivered(messageId, to, sentAt))(this.db.getSeat(to))))(this.db.insertMessage({ messageId, contextId: messageId, kind: "notice", from: "hub@system", to, text, sentAt, replyTo: null })))(uuidv7(), new Date().toISOString());
  receiptOut(id: string, seat: string, event: string, at: string) {
    const origin = this.db.prep("SELECT json_extract(extra_json,'$.fromHub') AS peer FROM messages WHERE message_id=?").get(id) as Frame;
    if (origin?.peer && origin.peer !== this.hubId) this.enqueue(origin.peer, { v: 0, type: "receipt", messageId: id, seat, event, at });
  }
  enqueue(peerId: string, frame: Frame) {
    if (peerId) this.db.tx(() => {
      const n = this.nextN(peerId);
      const line = JSON.stringify({ ...frame, n });
      if (Buffer.byteLength(line) > FRAME_LIMIT) throw new Error("frame too large");
      this.db.prep("INSERT INTO peer_outbox (peer_id, n, frame) VALUES (?,?,?)").run(peerId, n, line);
      this.st.out.add(peerId);
    });
  }
  saveCopy = (row: any) => ((now, group) => this.db.prep(`INSERT INTO seats (seat,cli,cli_version,model,machine,pid,cwd,joined_at,last_seen,epoch,groups_json,hooks_seen_json,wake,away,state,since,source,presence_n,via,session,started_at,owner_hub,last_state,link_down_since) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(seat) DO UPDATE SET cli=excluded.cli,cli_version=excluded.cli_version,model=excluded.model,machine=excluded.machine,pid=excluded.pid,cwd=excluded.cwd,joined_at=excluded.joined_at,last_seen=excluded.last_seen,epoch=excluded.epoch,groups_json=excluded.groups_json,hooks_seen_json=excluded.hooks_seen_json,wake=excluded.wake,away=excluded.away,state=excluded.state,since=excluded.since,source=excluded.source,presence_n=excluded.presence_n,via=excluded.via,session=excluded.session,started_at=excluded.started_at,owner_hub=excluded.owner_hub,last_state=NULL,link_down_since=NULL`).run(row.seat, row.cli || "agent", row.cliVersion ?? null, row.model ?? null, row.machine ?? null, row.pid ?? null, row.cwd || "/", row.joinedAt || now, row.lastSeen || now, row.epoch ?? 1, JSON.stringify(row.groups || [group]), JSON.stringify(row.hooksSeen || []), row.wake || "none", row.away ?? null, row.state || "unknown", row.since || row.joinedAt || now, row.source || "none", row.presenceN ?? 0, row.via || "join", row.session ?? null, row.startedAt ?? null, row.ownerHub || null, null, null))(new Date().toISOString(), `@${String(row.seat).split("@")[1] || "here"}`);
  lose(seat: string) {
    const row = this.db.getSeat(seat);
    if (!row || !this.owns(row)) return;
    const next = this.freshName(seat);
    if (!next) throw new Error("conflict");
    const recovery = row.via !== "derived" || row.reserved;
    this.db.tx(() => {
      this.db.upsertSeat({ ...row, seat: next, via: "derived", ownerHub: this.hubId });
      this.db.prep("UPDATE seats SET groups_json=?,reserved=? WHERE seat=?").run(JSON.stringify(row.groups), recovery ? 1 : 0, next);
      if (recovery) this.db.prep("UPDATE seats SET pid=NULL,session=NULL,started_at=NULL,state='offline' WHERE seat=?").run(next);
      const saved = this.db.getSeat(next)!;
      if (!this.rowFits(saved)) throw new Error("conflict");
      this.db.prep("UPDATE receipts SET inbox=? WHERE inbox=? AND read_at IS NULL AND dropped=0").run(next,seat);
      this.drop(seat);
      this.effects.push(() => {
        this.tombstone(seat, row.epoch);
        if (recovery) {
          const note = { text: `talky: ${seat} is on the other machine. recover as ${next}`, cli: row.cli };
          if (row.session && this.st.lost.size < 1000) this.st.lost.set(`s:${row.cli}:${row.session}`, note);
          if (row.pid && this.st.lost.size < 1000) this.st.lost.set(`p:${row.cli}:${row.pid}`, note);
        } else {
          this.hooks.bind?.(saved);
          this.hooks.note(next, true);
        }
        this.syncSeat(next);
      });
    });
  }

  markDown = (peerId: string) => !peerId || this.live(peerId) ? 0 : ((now) => this.db.prep(`UPDATE seats SET last_state=CASE WHEN source='link' THEN last_state ELSE state END, link_down_since=COALESCE(link_down_since, ?), state='offline', source='link', since=? WHERE owner_hub=?`).run(now, now, peerId))(new Date().toISOString());
  close(c: Conn, reason: string) {
    if (c.closed) return;
    c.closed = true;
    c.helloWait?.();
    this.db.prep("DELETE FROM snapshot WHERE conn=?").run(c.id);
    this.db.prep("DELETE FROM claims WHERE conn=?").run(c.id);
    c.snapshot = undefined;
    this.st.conns.delete(c.id);
    for (const [key, resolve] of this.st.scanWait) if (key.startsWith(c.id)) resolve(null);
    this.clearTimer(c);
    attempt(() => c.closeStream?.());
    const { host, peerId } = c, disconnected = peerId && !this.live(peerId);
    if (disconnected) this.st.holds.delete(peerId);
    if (reason === "stop" || reason === "dedup") return;
    const retry = ["timeout", "eof", "hold", "oversize"].includes(reason);
    if (disconnected) attempt(() => this.markDown(peerId));
    if (retry && c.role === "dial" && host && !this.st.held.has(host)) {
      const delay = Math.min(60000, (this.st.backoff.get(host) || 0) * 2 || this.envMs("TALKY_PEER_BACKOFF_MS", 1000));
      this.st.backoff.set(host, delay);
      this.st.retryAt.set(host, Date.now() + delay);
    }
    if (host) attempt(() => this.armHost(host));
    if (disconnected) attempt(() => this.armDials(peerId));
  }
  clearTimer = (c: Conn) => [`c:${c.id}`, c.host ? `h:${c.host}` : ""].forEach((key) => key && this.st.timers.has(key) && (clearTimeout(this.st.timers.get(key)!), this.st.timers.delete(key)));
  arm = (c: Conn) => this.armKey(c.host ? `h:${c.host}` : `c:${c.id}`, c.host);
  armHost = (host: string) => this.armKey(`h:${host}`, host);
  armKey = (key: string, host: string | null) => (this.st.timers.has(key) && (clearTimeout(this.st.timers.get(key)!), this.st.timers.delete(key)), ((conn, row) => !conn && (!row?.active || this.st.held.has(host || "") || !row.cmd_json || row.cmd_json === "[]") ? 0 : this.st.timers.set(key, setTimeout(() => this.tick(key, host), Math.max(30, conn ? ((Date.now() - conn.lastRx >= this.envMs("TALKY_PEER_PING_MS", 15000) ? this.envMs("TALKY_PEER_TIMEOUT_MS", 45000) : this.envMs("TALKY_PEER_PING_MS", 15000)) - (Date.now() - conn.lastRx)) : ((this.st.retryAt.get(host || "") || 0) - Date.now())))))([...this.st.conns.values()].find((c) => !c.closed && (host ? c.host === host : `c:${c.id}` === key)), host ? this.linkRow(host) : null));
  tick = (key: string, host: string | null) => (this.st.timers.delete(key), ((conn) => (conn ? ((idle) => idle >= this.envMs("TALKY_PEER_TIMEOUT_MS", 45000) ? this.close(conn, "timeout") : conn.peerId && idle >= this.envMs("TALKY_PEER_PING_MS", 15000) && this.emit(conn, { v: 0, type: "ping" }))(Date.now() - conn.lastRx) : host && !this.st.held.has(host) && ((row) => row?.active && row.cmd_json && row.cmd_json !== "[]" && Date.now() >= (this.st.retryAt.get(host) || 0) && attempt(() => this.spawn(host, JSON.parse(row.cmd_json))))(this.linkRow(host)), host && (this.linkRow(host)?.active || [...this.st.conns.values()].some((c) => !c.closed && c.host === host)) ? this.armHost(host) : !host && conn && this.arm(conn)))(host ? [...this.st.conns.values()].find((c) => !c.closed && c.host === host) : [...this.st.conns.values()].find((c) => !c.closed && `c:${c.id}` === key)));

  isUuid(value: string) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  }

  refused(messageId: string) {
    return this.db.prep(`SELECT peer_id AS peerId, code FROM expectations WHERE message_id=? AND code IS NOT NULL AND COALESCE(unresolved,0)=0 ORDER BY peer_id`).all(messageId) as { peerId: string; code: string }[];
  }

  unresolved(messageId: string) {
    return (this.db.prep(`SELECT peer_id AS peerId FROM expectations WHERE message_id=? AND COALESCE(unresolved,0)=1 ORDER BY peer_id`).all(messageId) as { peerId: string }[]).map((row) => row.peerId);
  }

  ackFrame(peerId: string, n: number) {
    const refused = this.db.prep("SELECT n,code FROM refusals WHERE peer_id=? AND n>? AND n<=? ORDER BY n").all(peerId,n-WINDOW,n);
    return refused.length ? { v: 0, type: "ack", n, refused } : { v: 0, type: "ack", n };
  }

  private fault(peer: string, code: string) {
    this.db.prep("UPDATE links SET fault=? WHERE peer_id=?").run(code,peer);
  }

  refuse(c: Conn, f: Frame, message: string, code = "bad_request") {
    this.db.prep("INSERT INTO refusals VALUES (?,?,?)").run(c.peerId, f.n, code);
    if (f.type === "recipients" || f.type === "receipt") {
      const id = typeof f.messageId === "string" && isValidUuidv7(f.messageId) ? f.messageId : "";
      const result = this.db.prep("UPDATE expectations SET code=COALESCE(code,?) WHERE peer_id=? AND message_id=?").run(code,c.peerId,id);
      if (!result.changes) {
        this.fault(c.peerId, code);
        this.db.prep(`UPDATE expectations SET unresolved=1 WHERE peer_id=? AND code IS NULL AND (settled=0 OR EXISTS
          (SELECT 1 FROM receipts WHERE message_id=expectations.message_id AND hub_id=peer_id AND read_at IS NULL))`).run(c.peerId);
      }
    }
    this.effects.push(() => this.emit(c, { v: 0, type: "error", n: f.n, code, message }));
  }

  storedCmd(row: any) {
    if (!row?.cmd_json || row.cmd_json === "[]") return null;
    const parsed = attempt(() => JSON.parse(row.cmd_json));
    return Array.isArray(parsed) && parsed.length && parsed.every((part) => typeof part === "string") ? parsed as string[] : null;
  }

  async rearm(row: any) {
    const host = String(row.host || "");
    const dialing = this.storedCmd(row);
    if (!dialing) {
      this.st.held.delete(host);
      if (row.peer_id) this.st.held.delete(`peer:${row.peer_id}`);
      this.db.prep("UPDATE links SET active=1, error=NULL WHERE peer_id=?").run(row.peer_id);
      const connected = !!(row.peer_id && this.live(row.peer_id));
      return { host, peerId: row.peer_id ?? null, peerName: row.peer_name ?? null, connected, dial: false, error: null };
    }
    return this.dialHost(host, dialing, false);
  }

  async dialHost(raw: string, command: string[], allowNew = true) {
    const prior = this.linkRow(raw);
    if (!this.allowCmd(raw, command)) return { host: raw, peerId: null, connected: false, forbidden: true, error: "forbidden", dial: true };
    this.st.held.delete(raw);
    if (prior?.peer_id) this.st.held.delete(`peer:${prior.peer_id}`);
    this.st.retryAt.set(raw, 0);
    if (prior?.error === "history_mismatch" && prior.peer_id < this.hubId && this.linkRow(`peer:${prior.peer_id}`))
      return { host: raw, peerId: prior.peer_id, connected: false, dial: true, error: "history_mismatch" };
    this.proposeReset(prior);
    if (prior?.peer_id) this.db.prep("UPDATE links SET active=1 WHERE peer_id=?").run(prior.peer_id);
    this.db.prep(`INSERT INTO links (host, cmd_json, active, accept_new) VALUES (?,?,1,?)
      ON CONFLICT(host) DO UPDATE SET cmd_json=excluded.cmd_json, active=1, error=NULL, accept_new=excluded.accept_new`).run(raw, JSON.stringify(command), Number(allowNew));
    for (const c of [...this.st.conns.values()]) if (c.host === raw) this.close(c, "relink");
    const conn = this.spawn(raw, command)!;
    const hello = Promise.withResolvers<void>();
    conn.helloWait = hello.resolve;
    await Promise.race([hello.promise, Bun.sleep(3000)]);
    const row = this.linkRow(raw);
    const connected = !!(row?.peer_id && this.live(row.peer_id));
    return { host: raw, peerId: connected ? row.peer_id : null, peerName: row?.peer_name ?? null, connected, dial: true, error: row?.error || (connected ? null : "unreachable") };
  }

  proposeReset(row: any) {
    if (!row || row.error !== "history_mismatch") return;
    if (!row.reset_epoch) {
      const epoch = crypto.randomUUID();
      const from = String(row.epoch || "0");
      this.db.prep("UPDATE links SET reset_epoch=?, reset_from=? WHERE host=?").run(epoch, from, row.host);
      row.reset_epoch = epoch;
      row.reset_from = from;
    }
  }

  private renumber(peerId: string) {
    // The kth remaining frame has old n >= k. Move in order inside the
    // snapshot transaction so no row can overwrite an unvisited successor.
    this.db.prep("DELETE FROM refusals WHERE peer_id=?").run(peerId);
    this.db.prep("DELETE FROM peer_ack WHERE peer_id=?").run(peerId);
    let cursor = 0;
    for (;;) {
      const row = this.db.prep("SELECT n,frame FROM peer_outbox WHERE peer_id=? AND n>? ORDER BY n LIMIT 1").get(peerId,cursor) as Frame;
      if (!row) return;
      cursor = row.n;
      this.db.prep("DELETE FROM peer_outbox WHERE peer_id=? AND n=?").run(peerId,cursor);
      this.enqueue(peerId, JSON.parse(row.frame));
    }
  }

  refusedOk(n: number, list: unknown) {
    if (list === undefined) return true;
    if (!Array.isArray(list)) return false;
    const seen = new Set<number>();
    const floor = Math.max(1, n - 31);
    for (const item of list) {
      if (!item || typeof item !== "object") return false;
      const num = (item as Frame).n;
      const code = (item as Frame).code;
      if (!Number.isSafeInteger(num) || num < floor || num > n || seen.has(num)) return false;
      if (code !== "bad_request" && code !== "too_large" && code !== "not_owner" && code !== "id_conflict") return false;
      seen.add(num);
    }
    return true;
  }

  applyRefused(c: Conn, frame: Frame) {
    const list = Array.isArray(frame.refused) ? frame.refused as Frame[] : [];
    for (const item of list) {
      const stored = this.db.prep("SELECT frame FROM peer_outbox WHERE peer_id=? AND n=?").get(c.peerId, item.n) as { frame?: string } | null;
      if (!stored?.frame) continue;
      const parsed = JSON.parse(stored.frame);
      if (parsed.type !== "message") this.fault(c.peerId,item.code);
      else this.db.prep("UPDATE expectations SET code=? WHERE message_id=? AND peer_id=? AND code IS NULL AND settled=0")
        .run(item.code,parsed.message.messageId,c.peerId);
    }
  }

  freshName(seat: string) {
    const parts = seat.split("@");
    const stem = (parts[0] || "a").replace(/-\d+$/, "") || "a";
    const domain = parts[1] || "here";
    const taken = new Set(this.db.listSeats().map((row) => row.seat));
    for (const [name] of this.db.prep("SELECT seat FROM receipts UNION SELECT inbox FROM receipts").values() as [string][]) taken.add(name);
    for (let n = 2; n <= 9999; n++) {
      const cand = `${stem.slice(0, 31 - String(n).length).replace(/-+$/, "")}-${n}@${domain}`;
      if (!taken.has(cand)) return cand;
    }
    return "";
  }

  claimOf(row: StoredSeat) {
    return { ownerHub: row.ownerHub || this.hubId, epoch: row.epoch, joinedAt: row.joinedAt, via: row.via || "join" };
  }

  commitRow(c: Conn, incoming: Frame) {
    const row = incoming as StoredSeat;
    const seat = row.seat;
    const cur = this.db.getSeat(seat);
    if (incoming.deleted) {
      if (cur?.ownerHub === c.peerId && cur.epoch === row.epoch) this.drop(seat);
      this.db.prep("DELETE FROM claims WHERE conn=? AND seat=? AND json_extract(data,'$.epoch')=?").run(c.id,seat,row.epoch);
      return;
    }
    const remember = () => this.db.prep("INSERT OR REPLACE INTO claims VALUES (?,?,?)").run(c.id, seat, JSON.stringify(row));
    if (cur?.ownerHub === c.peerId) {
      if (row.epoch === cur.epoch && (row.joinedAt !== cur.joinedAt || row.via !== cur.via)) throw new Error("conflict");
      if (row.epoch < cur.epoch) return;
      if (row.epoch === cur.epoch && cur.source !== "link" && row.presenceN <= cur.presenceN)
        Object.assign(row, { state: cur.state, since: cur.since, source: cur.source, presenceN: cur.presenceN });
    } else if (cur) {
      if (!this.wins(cur, row)) {
        remember();
        this.effects.push(() => this.emit(c, {
          v: 0, type: "error", code: "seat_taken", message: "seat kept", seat,
          ownerHub: cur.ownerHub || this.hubId, winner: this.claimOf(cur), loser: this.claimOf(row),
        }));
        return;
      }
      if (this.owns(cur)) this.lose(seat);
    }
    remember();
    this.saveCopy(row);
  }

  commitTopic(c: Conn, f: Frame) {
    const hub = f.hubId;
    const cur = this.db.prep("SELECT updated_at AS at, hub_id AS hub FROM topics WHERE grp=?").get(f.group) as { at?: string; hub?: string } | null;
    if (!cur || this.later(f.updatedAt, hub, cur.at || "", cur.hub || ""))
      this.db.setTopic(f.group, f.topic, f.updatedAt, hub);
  }

  onSeatTaken(c: Conn, f: Frame) {
    if (!this.validSeat(f.seat)) return;
    const row = this.db.getSeat(f.seat);
    const claim = this.db.prep("SELECT data FROM claims WHERE conn=? AND seat=?").get(c.id,f.seat) as Frame;
    const winner = claim && JSON.parse(claim.data);
    const matches = (claim: Frame, actual: StoredSeat) => Object.entries(this.claimOf(actual)).every(([k,v]) => claim?.[k] === v);
    if (!row || !this.owns(row) || !matches(f.loser,row) || c.peerId !== f.ownerHub || !winner || !matches(f.winner,winner)) return;
    if (!this.wins(row,winner)) return this.close(c,"eof");
    this.db.tx(() => this.commitRow(c,winner));
  }
}
