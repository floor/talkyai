import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { attempt, ensureDir, formatHookPayload, getPaths, isTimestamp, isValidGroup, isValidSeat, isValidUuidv7, uuidv7 } from "../shared/config.ts";
import { getParentChain, getProcessInfo, isPidAlive, recogniseCli } from "../shared/proc.ts";
import type { Message, MessageKind, Presence, SeatRecord, SendRecipientResult, State } from "../shared/types.ts";
import { FRAME_LIMIT } from "./frames.ts";
import { HubDb, sameMessage, type StoredSeat } from "./db.ts";
import { PeerEngine } from "./peer-engine.ts";

type SendBody = Record<string, unknown> & Pick<Message, "from" | "to" | "text"> & Partial<Pick<Message, "messageId" | "kind" | "replyTo">>;
type Batch = Array<Message & { seq: number }>;
type Waiter = { epoch: number; hook?: { event: string; pid: number }; finish: (response?: Response) => void };

interface Handoff {
  id?: string;
  epoch: number;
  pid?: number;
  throughSeq: number;
  seqs: Set<number>;
  at: number;
  hook: boolean;
}

type Packed = { body: string; offered: Batch; pointer: boolean };

const err = (code: string, message: string, status: number, extra?: Record<string, unknown>) =>
  Response.json({ error: { code, message }, ...extra }, { status });
const oneLine = (v: string) => Buffer.byteLength(v) <= 4096 && !/[\r\n]/.test(v);

const closed = (extra?: Record<string, string>) => new Response(null, { status: 204, headers: { Connection: "close", ...extra } });

const WORKING_HOOKS = ["UserPromptSubmit", "PostToolUse", "BeforeAgent", "AfterTool", "PreToolUse", "PreInvocation", "PostInvocation", "postToolUse"];
const HOOK_STATES: Record<string, State> = { ...Object.fromEntries(WORKING_HOOKS.map((event) => [event, "working"])), pre_agent: "working", post_tool: "working", Stop: "idle", SessionStart: "idle", sessionStart: "idle", post_agent: "idle", session_start: "idle", AfterAgent: "idle", Notification: "blocked", notification: "blocked", SessionEnd: "offline", session_end: "offline", sessionEnd: "offline" };
const hookCanShow = (cli: string, event: string) => ((table: Record<string, string>) => (table[cli] || "UserPromptSubmit,PostToolUse,Stop").split(",").includes(event))({ grok: "Stop", "cursor-agent": "Stop,sessionStart,postToolUse", agy: "PreInvocation,Stop", vibe: "pre_agent,post_tool,post_agent", gemini: "BeforeAgent,AfterTool,AfterAgent" });
const continuesTurn = (event: string) => ["Stop", "AfterAgent", "post_agent"].includes(event);
// Verified output channels in docs/clis.md. Unknown versions are pointer-only.
const inlineAllowed = ({cli, cliVersion}: StoredSeat, event: string) =>
  ["darwin","linux"].includes(process.platform) && (
    cli === "claude" && cliVersion === "2.1.348" && ["UserPromptSubmit","PostToolUse","Stop","listener"].includes(event)
    || cli === "agy" && cliVersion === "1.5.32" && event === "Stop"
    || cli === "vibe" && cliVersion === "3.1.4" && ["pre_agent","post_tool","post_agent"].includes(event));
const HOOK_HOLD_CLIS = new Set(["grok", "cursor-agent", "agy", "vibe"]);
const SEND_FIELDS = new Set(["seat", "epoch", "messageId", "from", "to", "kind", "text", "replyTo"]);
const positiveInt = (value: string | null) => ((n) => Number.isInteger(n) && n > 0 ? n : 0)(Number(value || "0"));

const pidReused = (ex: { pid?: number; startedAt?: string }) => !!ex.pid && !!ex.startedAt && ((at) => !!at && at !== ex.startedAt)(getProcessInfo(ex.pid)?.startedAt);

export function deriveGroup(cwd: string): string {
  const slug = (cwd.split(/[\\/]/).filter(Boolean).pop() || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "").slice(0, 32).replace(/-+$/, "");
  return !slug || slug === "system" ? "here" : slug;
}

function deriveSeatName(cli: string, n: number): string {
  const base = cli.toLowerCase().replace(/[^a-z0-9-]+/g, "").replace(/^[^a-z]+/, "") || "agent";
  const room = n <= 1 ? 32 : Math.max(1, 32 - String(n).length - 1);
  const stem = base.slice(0, room).replace(/-+$/, "") || (n <= 1 ? "agent" : "a");
  return n <= 1 ? stem : `${stem}-${n}`;
}

export class TalkyHub {
  private db!: HubDb;
  private waiters = new Map<string, Waiter>();
  private rateWindow = new Map<string, number[]>();
  private hookShownHold = new Map<string, Handoff[]>();
  private pendingJoinNotice = new Map<string, { tookOver: boolean }>();
  private eventSubs = new Set<{ seat: string; send: (line: string) => void; close: () => void }>();
  private nextSweep = 0;
  private rateLimit = Number(process.env.TALKY_RATE_LIMIT || "20");
  private server: ReturnType<typeof Bun.serve> | null = null;
  private lockDb: Database | null = null;
  private paths = getPaths();
  private peers!: PeerEngine;

  private checkEpoch(seat: string, epoch: number): Response | null {
    const row = isValidSeat(seat) ? this.db.getSeat(seat) : null;
    return !isValidSeat(seat) ? err("bad_request", `Invalid seat: ${seat}`, 400)
      : !row ? err("unknown_address", `Unknown seat: ${seat}`, 404)
      : row.reserved ? err("seat_in_use", `Join ${seat} to recover its inbox`, 409)
      : row.ownerHub && row.ownerHub !== this.peers.hubId ? err("not_owner", `Seat ${seat} is owned by another hub`, 403)
      : !Number.isFinite(epoch) || row.epoch !== epoch ? err("stale_epoch", `Stale epoch for ${seat}`, 409)
      : null;
  }

  private checkRateLimit(seat: string): number | null {
    const now = Date.now();
    const cutoff = now - 60_000;
    if (now >= this.nextSweep) {
      for (const [key, times] of this.rateWindow) if (!times.length || times.at(-1)! <= cutoff) this.rateWindow.delete(key);
      this.nextSweep = now + 60_000;
    }
    const arr = (this.rateWindow.get(seat) || []).filter(t => t > cutoff);
    if (arr.length >= this.rateLimit) return Math.max(1, Math.ceil((arr[0] - cutoff) / 1000));
    this.rateWindow.set(seat, arr);
    return null;
  }

  private setHolds = (seat: string, holds: Handoff[]) =>
    holds.length ? this.hookShownHold.set(seat, holds) : this.hookShownHold.delete(seat);
  private activeHolds = (seat: string) =>
    (this.hookShownHold.get(seat) || []).filter((h) => Date.now() - h.at < 10_000);

  private *eligible(seat: string, waiting: boolean) {
    const holds = this.activeHolds(seat);
    this.setHolds(seat, holds);
    for (const m of this.db.unread(seat, waiting)) if (!holds.some(h => h.seqs.has(m.seq))) yield m;
  }

  private holdInFlight(seat: string, msgs: Array<Message & { seq: number }>, epoch: number, hook: boolean, pid?: number, id?: string): void {
    const holds = this.activeHolds(seat);
    holds.push({ ...(id ? { id } : {}), epoch, ...(pid ? { pid } : {}), throughSeq: msgs[msgs.length - 1].seq, seqs: new Set(msgs.map((m) => m.seq)), at: Date.now(), hook });
    this.hookShownHold.set(seat, holds);
  }

  private trimHolds(seat: string): void {
    const holds = this.activeHolds(seat);
    for (const h of holds) for (const seq of h.seqs) if (!this.db.unreadId(seat,seq)) h.seqs.delete(seq);
    this.setHolds(seat, holds.filter((h) => h.seqs.size > 0));
  }

  private emitEvent(seat: string, ev: Record<string, unknown>) {
    if (!this.eventSubs.size) return;
    const line = JSON.stringify(ev) + "\n";
    for (const sub of this.eventSubs) {
      if (!sub.seat || sub.seat === seat) attempt(() => sub.send(line));
    }
  }

  private pushState = (msg: Message, p: Presence) => msg.kind === "notice" ? "none"
    : p.state === "working" ? "in-turn" : p.state === "blocked" ? "held" : "none";

  private emitMsgEvent(seat: string, msg: Message, seq: number, push?: string) {
    if (!this.eventSubs.size) return;
    const row = this.db.getSeat(seat), p = this.resolvePresence(seat, row), wake = row?.wake || "none";
    const detail = { type: "message", seat, messageId: msg.messageId, seq, from: msg.from, to: msg.to, kind: msg.kind };
    this.emitEvent(seat, { ...detail, state: p.state, wake, push: push ?? this.pushState(msg, p), unread: this.db.countUnreadForSeat(seat), at: new Date().toISOString() });
  }

  private eventStream(seat: string, signal: AbortSignal) {
    if (seat && !isValidSeat(seat)) return err("bad_request", `Invalid seat: ${seat}`, 400);
    let cancel: () => void;
    const stream = new ReadableStream({
      start: (ctrl) => {
        const close = () => attempt(() => ctrl.close());
        const send = (line: string) => {
          const chunk = Buffer.from(line);
          if ((ctrl.desiredSize ?? 0) < chunk.length) return cancel();
          ctrl.enqueue(chunk);
        };
        const sub = { seat, send, close };
        cancel = () => { signal.removeEventListener("abort", cancel); this.eventSubs.delete(sub); close(); };
        this.eventSubs.add(sub);
        send(JSON.stringify({ type: "ready", hubId: this.peers.hubId, hubName: this.peers.hubName }) + "\n");
        if (signal.aborted) cancel();
        else signal.addEventListener("abort", cancel, { once: true });
      },
      cancel: () => cancel(),
    }, new ByteLengthQueuingStrategy({ highWaterMark: 256 * 1024 }));
    return new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } });
  }

  private clearSeat(seat: string) {
    this.waiters.get(seat)?.finish();
    this.hookShownHold.delete(seat);
    this.pendingJoinNotice.delete(seat);
  }

  private flushWaiters(seat: string) {
    const waiter = this.waiters.get(seat);
    const response = waiter && attempt(() => this.answerWait(seat, waiter));
    if (response) waiter!.finish(response);
    return !!response;
  }

  // Check the final wire row inside the transaction. Only publish committed changes.
  private mutate(seat: string, fn: () => void): StoredSeat | Response {
    let saved: StoredSeat;
    try {
      saved = this.db.tx(() => {
        fn();
        const row = this.db.getSeat(seat)!;
        if (!this.peers.rowFits(row)) throw new Error("TOO_LARGE");
        return row;
      });
    } catch (e) {
      if (e instanceof Error && e.message === "TOO_LARGE") return err("too_large", "Owned row exceeds 262,144 bytes", 413);
      throw e;
    }
    this.peers.syncSeat(seat, saved);
    return saved;
  }

  private addsMember(group: string, seat: string) {
    const row = this.db.getSeat(seat);
    if (row && (row.groups || []).includes(group)) return false;
    return !!this.db.prep(`SELECT 1 FROM seats, json_each(groups_json) AS member
      WHERE (owner_hub IS NULL OR owner_hub=?) AND member.value=? LIMIT 1 OFFSET 999`).get(this.peers.hubId,group);
  }

  private parseTimeout(raw: string | null): number | Response {
    if (raw == null) return 30;
    const n = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(n) || n <= 0) return err("bad_request", "Invalid timeout", 400);
    return Math.min(3600, Math.max(1, n));
  }

  private joinLine(seat: string, tookOver: boolean) {
    const { others } = this.db.prep("SELECT COUNT(*) AS others FROM seats WHERE seat!=?").get(seat) as { others:number };
    return `talky: joined as ${seat} (${others} other seat${others === 1 ? "" : "s"})${tookOver ? "; took over from earlier session" : ""}`;
  }

  private packHook(row: StoredSeat, event: string, waiting: boolean, lead = ""): Packed | null {
    const inline = inlineAllowed(row, event);
    const encode = (messages: Batch, prefix = lead) => formatHookPayload(event, messages, row.cli, prefix);
    const offered: Batch = [];
    let body = inline && lead ? encode([]) : "";
    let ordinary = false, fits = inline;
    for (const m of this.eligible(row.seat, waiting)) {
      if (fits) {
        const candidate = encode([...offered, m]);
        if (Buffer.byteLength(candidate) <= 8192) {
          body = candidate;
          offered.push(m);
          if (m.kind !== "notice") ordinary = true;
          continue;
        }
        fits = false;
      }
      if (ordinary || (!waiting && body)) break;
      if (m.kind === "notice" && (waiting || !inline)) continue;
      return { body: encode([], "Run talky unread."), offered: waiting ? [m] : [], pointer: true };
    }
    return body && (!waiting || ordinary) ? { body, offered, pointer: false } : null;
  }

  private notify(seat: string, messages: Batch) {
    const now = new Date().toISOString();
    this.db.tx(() => {
      this.db.setWake(seat, "none");
      for (const m of messages) this.db.markNotified(m.messageId, seat, now);
    });
  }

  private commitPack(seat: string, epoch: number, pack: Packed, pid: number | undefined, waiting: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (!pack.offered.length) return headers;
    if (waiting) this.notify(seat, pack.offered);
    if (pack.pointer) {
      if (waiting) this.holdInFlight(seat, pack.offered, epoch, true, pid);
      return headers;
    }
    const id = crypto.randomUUID();
    this.holdInFlight(seat, pack.offered, epoch, true, pid, id);
    headers["Talky-Offer"] = id;
    headers["Talky-Epoch"] = String(epoch);
    headers["Talky-Through"] = String(pack.offered[pack.offered.length - 1].seq);
    return headers;
  }

  private answerWait(seat: string, waiter: Waiter): Response | null {
    if (waiter.hook) {
      const row = this.db.getSeat(seat);
      if (!row) return null;
      const pack = this.packHook(row, waiter.hook.event, true);
      if (!pack) return null;
      return Response.json({ output: pack.body }, { headers: this.commitPack(seat, waiter.epoch, pack, waiter.hook.pid, true) });
    }
    const messages = Array.from(this.eligible(seat, true));
    if (!messages.some(m => m.kind !== "notice")) return null;
    this.notify(seat, messages);
    this.holdInFlight(seat, messages, waiter.epoch, false);
    return Response.json({ messages });
  }

  private heldProcess(rec: {pid?: number; startedAt?: string | null}, machine: string) {
    if (!rec.pid || !rec.startedAt || getProcessInfo(rec.pid)?.startedAt !== rec.startedAt) return null;
    return this.db.localPid(rec.pid,rec.startedAt).find(r => !r.reserved && r.machine === machine);
  }

  private resolvePresence(seat: string, row = this.db.getSeat(seat)): Presence {
    if (!row) return { seat, state: "offline", since: new Date().toISOString(), source: "none" };
    if (row.source === "link" || (row.ownerHub && row.ownerHub !== this.peers.hubId))
      return { seat, state: row.source === "link" ? "offline" : row.state, since: row.since, source: row.source, cli: row.cli };
    if ((typeof row.pid === "number" && row.pid > 0 && (!isPidAlive(row.pid) || pidReused(row))) || row.state === "offline")
      return { seat, state: "offline", since: row.since, source: "none", cli: row.cli };
    const age = Date.now() - Date.parse(row.since);
    if (row.source === "hook" && !(row.state === "working" && Number.isFinite(age) && age > 120_000))
      return { seat, state: row.state, since: row.since, source: "hook", cli: row.cli };
    return { seat, state: "unknown", since: row.joinedAt, source: "none", cli: row.cli };
  }

  private handleSend(body: SendBody): Response {
    if (body.kind !== undefined && body.kind !== "notice" && body.kind !== "message") return err("bad_request", "Invalid kind", 400);
    const kind: MessageKind = body.kind === "notice" ? "notice" : "message";
    const rejected = typeof body.to !== "string" || (!isValidSeat(body.to) && !isValidGroup(body.to))
      ? err("bad_request", `Invalid target address: ${body.to}`, 400)
      : typeof body.text !== "string" || Buffer.byteLength(body.text, "utf8") > 65536
          ? err("too_large", "Message text exceeds 65,536 bytes", 413)
          : null;
    if (rejected) return rejected;
    if (["moved","seq","sentAt","contextId","fromHub"].some(key => Object.hasOwn(body,key))) return err("bad_request", "Reserved message field", 400);
    const messageId = body.messageId ?? uuidv7();
    if (!isValidUuidv7(messageId)) return err("bad_request", `Invalid UUIDv7 messageId: ${messageId}`, 400);

    const extra = Object.fromEntries(Object.entries(body).filter(([k]) => !SEND_FIELDS.has(k)));
    if (this.db.prep("SELECT 1 FROM decisions WHERE message_id=?").get(messageId))
      return err("id_conflict", `Message ${messageId} already belongs to a peer`, 409);
    const existing = this.db.getMessage(messageId);
    if (existing) {
      if (!sameMessage(existing, { ...body, kind })) return err("id_conflict", `Message ${messageId} already exists with different body`, 409);
      const pendingHubs = this.peers.waiting(messageId);
      const recipients = this.db.getReceipts(messageId).map((r) => {
        const { state, since, source } = this.resolvePresence(r.seat);
        const receipt = r.readAt ? "read" : r.notifiedAt ? "notified" : r.deliveredAt ? "delivered" : "sent";
        return { seat: r.seat, state, since, source, away: this.db.getSeat(r.seat)?.away ?? null, receipt, push: "none" };
      });
      return Response.json({ message: existing, messageId: existing.messageId, seq: existing.seq, sentAt: existing.sentAt, recipients, ...(pendingHubs.length ? { pendingHubs } : {}) });
    }

    let contextId = messageId;
    const replyTo = body.replyTo ?? null;
    if (replyTo) {
      const parent = this.db.getMessage(replyTo);
      if (!parent) return err("unknown_message", `Unknown replyTo: ${replyTo}`, 404);
      if (parent.kind === "notice") return err("notice_no_reply", "Cannot reply to a notice", 409);
      contextId = parent.contextId;
    }

    let recipientRows: StoredSeat[] = [];
    if (isValidGroup(body.to)) {
      const senderRow = this.db.getSeat(body.from);
      if (!senderRow || !(senderRow.groups || []).includes(body.to))
        return err("not_member", `${body.from} is not a member of ${body.to}`, 403);
      recipientRows = this.db.getGroupMembers(body.to).filter((s) => s.seat !== body.from);
    } else {
      const targetRow = this.db.getSeat(body.to);
      if (!targetRow) return err("unknown_address", `Unknown seat: ${body.to}`, 404);
      recipientRows = [targetRow];
    }

    const ownedRows = recipientRows.filter((r) => this.peers.owns(r));
    const active = new Set(this.peers.peerIds());
    const remoteRows = recipientRows.filter(r => !this.peers.owns(r) && active.has(r.ownerHub!));
    if (!isValidGroup(body.to) && !ownedRows.length && !remoteRows.length)
      return err("unknown_address", `Unknown seat: ${body.to}`, 404);
    const presences = ownedRows.map((r) => this.resolvePresence(r.seat, r));
    const sentAt = new Date().toISOString();
    const msg: Message & Record<string, unknown> = { ...extra, messageId, contextId, kind, from: body.from, to: body.to, text: body.text, sentAt, replyTo };
    if (Buffer.byteLength(JSON.stringify(msg)) > 131072) return err("too_large", "Message exceeds 131,072 bytes", 413);
    const retryAfter = this.checkRateLimit(body.from);
    if (retryAfter !== null) return err("rate_limited", "Rate limit exceeded", 429, { retryAfter });
    let peerOut = { recipients: [] as SendRecipientResult[], pendingHubs: [] as string[] };
    const seq = this.db.tx(() => {
      this.db.setAway(body.from, null);
      this.db.touchSeat(body.from);
      const insertedSeq = this.db.insertMessage(msg, extra);
      ownedRows.forEach((row, i) => {
        this.db.upsertReceiptSent(messageId, row.seat, insertedSeq, sentAt);
        if (presences[i].state !== "offline") this.db.markDelivered(messageId, row.seat, sentAt);
      });
      msg.seq = insertedSeq;
      if (isValidGroup(body.to) || remoteRows.length) peerOut = this.peers.forward(msg, remoteRows, isValidGroup(body.to));
      return insertedSeq;
    });
    this.rateWindow.get(body.from)!.push(Date.now());
    const results: SendRecipientResult[] = ownedRows.map((seatRec, i) => {
      const p = presences[i];
      const push = kind === "notice" || p.state === "offline" ? "none" : this.flushWaiters(seatRec.seat) ? "notified" : this.pushState(msg, p);
      this.emitMsgEvent(seatRec.seat, msg, seq, push);
      return { seat: seatRec.seat, state: p.state, since: p.since, source: p.source, away: seatRec.away ?? null, receipt: p.state === "offline" ? "sent" : "delivered", push };
    });
    this.peers.syncSeat(body.from);
    return Response.json({ message: msg, messageId, seq, sentAt, recipients: [...results, ...peerOut.recipients], ...(peerOut.pendingHubs.length ? { pendingHubs: peerOut.pendingHubs } : {}) });
  }

  private resolveHookSeat(params: URLSearchParams): StoredSeat | null {
    const pid = positiveInt(params.get("pid"));
    if (!pid) return null;
    const named = params.get("seat") || "", cli = params.get("cli") || "", session = params.get("session") || "", started = params.get("startedAt") || "";
    return this.lookupProcess(getParentChain(pid, 9), s =>
      (!named || s.seat === named) && (!cli || cli === "auto" || s.cli === cli)
      && (!session || s.session === session) && (!started || s.startedAt === started));
  }

  private lookupProcess(chain: {pid:number; exe:string; startedAt?:string}[], agrees = (_: StoredSeat) => true) {
    const machine = os.hostname();
    for (const info of chain) {
      const hits = this.db.localPid(info.pid).filter(s => s.machine === machine && s.state !== "offline"
        && isPidAlive(info.pid) && (!s.startedAt || s.startedAt === info.startedAt));
      if (hits.length || recogniseCli(info.exe)) return hits.find(agrees) ?? null;
    }
    return null;
  }

  private async readCapped(req: Request) {
    if (Number(req.headers.get("content-length")) > FRAME_LIMIT) return null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of req.body ?? []) {
      size += chunk.byteLength;
      if (size > FRAME_LIMIT) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private async jsonBody(req: Request) {
    const text = await this.readCapped(req);
    if (text == null) return err("too_large", "body too large", 413);
    const value = attempt(() => JSON.parse(text || "{}"));
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : err("bad_request", "invalid json", 400);
  }

  private async peerFrame(req: Request, conn: string) {
    const text = await this.readCapped(req);
    if (text == null) return err("too_large", "frame too large", 413);
    return this.peers.frame(conn, text) ? new Response(null, { status: 204 }) : err("not_found", "unknown conn", 404);
  }

  private joinResult(row: StoredSeat) {
    return Response.json({ ok: true, row, seat: row.seat, epoch: row.epoch, topic: this.db.getTopic("@" + row.seat.split("@")[1]) });
  }

  private async route(req: Request, { pathname, searchParams: params }: URL): Promise<Response> {
    const route = req.method + " " + pathname, conn = params.get("conn") || "";
    if (/^\/v\d+\//.test(pathname) && !pathname.startsWith("/v0/"))
      return err("protocol", "Unsupported protocol version", 426);
    if (route === "GET /v0/health")
      return Response.json({ protocol: 0, time: new Date().toISOString(), ok: true, hubId: this.peers.hubId, hubName: this.peers.hubName });
    if (route === "GET /v0/events") return this.eventStream(params.get("seat") || "", req.signal);
    if (route === "GET /v0/peer/stream") return this.peers.stream(conn, req.signal);
    if (route === "POST /v0/peer/frame") return this.peerFrame(req, conn);
    if (route === "GET /v0/links") return Response.json(this.peers.links());
    if (["/v0/peer/stream", "/v0/peer/frame", "/v0/links", "/v0/unlink"].includes(pathname)
        && route !== "POST /v0/links" && route !== "POST /v0/unlink")
      return err("bad_request", `Unknown route: ${pathname}`, 404);

    if (route === "POST /v0/hook") {
      const cli = params.get("cli") || "";
      const event = params.get("event") || "";
      const reqPid = positiveInt(params.get("pid"));
      const state = HOOK_STATES[event];
      const now = new Date().toISOString();
      const row = this.resolveHookSeat(params);
      const Connection = req.headers.get("connection")?.toLowerCase() === "keep-alive" ? "keep-alive" : "close";
      const headers: Record<string, string> = { "Content-Type": "application/json", Connection };
      if (!row) {
        const lost = this.peers.takeLost(cli, params.get("session") || "", params.get("pid") || "",
          (noteCli) => hookCanShow(noteCli, event));
        return lost ? new Response(formatHookPayload(event, [], lost.cli, lost.text), { headers }) : closed({ Connection });
      }
      const seat = row.seat;
      const result = this.mutate(seat, () => {
        if (state === "offline") { this.db.markOffline(seat, now, true); this.db.touchSeat(seat, event); }
        else if (state) this.db.updatePresence(seat, state, now, "hook", undefined, event);
        else this.db.touchSeat(seat, event);
      });
      if (result instanceof Response) return result;
      if (state === "offline") {
        this.clearSeat(seat);
        return closed({ Connection });
      }
      if (hookCanShow(row.cli, event)) {
        const joinNote = this.pendingJoinNotice.get(seat);
        const pack = this.packHook(row, event, false, joinNote ? this.joinLine(seat, joinNote.tookOver) : "");
        // Turn-end continuation hooks must never block a turn for a pointer, join line, or notice alone.
        if (pack && (!continuesTurn(event) || (!pack.pointer && pack.offered.some((m) => m.kind !== "notice")))) {
          if (joinNote && !pack.pointer) this.pendingJoinNotice.delete(seat);
          return new Response(pack.body, { headers: { ...headers, ...this.commitPack(seat, row.epoch, pack, reqPid, false) } });
        }
      }
      const talkyHold = continuesTurn(event) && HOOK_HOLD_CLIS.has(row.cli);
      return closed(talkyHold ? { Connection, "Talky-Hold": "1" } : { Connection });
    }

    if (route === "POST /v0/hook/shown") {
      const row = this.resolveHookSeat(params);
      const through = Number(params.get("through") || "0");
      const reqPid = positiveInt(params.get("pid")), reqEpoch = positiveInt(params.get("epoch"));
      const offer = params.get("offer") || "";
      const holds = row && through > 0 ? this.activeHolds(row.seat) : [];
      const rowPid = row?.pid || 0;
      const hold = row ? holds.find((h) => !!h.id && h.id === offer && h.hook && h.throughSeq === through && reqEpoch === h.epoch && (!reqPid || (h.pid ? h.pid === reqPid : !rowPid || rowPid === reqPid))) : undefined;
      if (row && hold) {
        const seat = row.seat;
        const now = new Date().toISOString();
        this.db.tx(() => {
          for (const seq of hold.seqs) {
            const id = this.db.unreadId(seat,seq);
            if (id) this.db.markRead(id,seat,now);
          }
        });
        this.setHolds(seat, holds.filter((h) => h !== hold));
        this.emitEvent(seat, { type: "read", seat, through, unread: this.db.countUnreadForSeat(seat), at: now });
      }
      return closed();
    }

    const isGet = req.method === "GET";
    const body = isGet ? {} as Record<string, unknown> : await this.jsonBody(req);
    if (body instanceof Response) return body;
    if (route === "POST /v0/unlink") return Response.json(this.peers.unlink(body));
    if (route === "POST /v0/links") {
      const out = await this.peers.linkHost(body);
      if ("forbidden" in out) return err("forbidden", out.error, 403);
      return "bad" in out ? err("bad_request", out.error, 400) : Response.json(out);
    }
    if (route === "POST /v0/join") {
      const rec = body as unknown as SeatRecord & { hook?: boolean; pids?: number[] };
      const machine = os.hostname();
      let tookOver = false;
      const offlineSeats: string[] = [];
      if (rec.hook) {
        const held = this.heldProcess(rec, machine);
        if (held) {
          if (held.state !== "offline" && held.session === (rec.session || undefined) && held.cli === rec.cli
              && held.cliVersion === rec.cliVersion) return this.joinResult(held);
          rec.seat = held.seat;
          rec.via = held.via || "join";
        } else if (rec.seat) {
          if (!isValidSeat(rec.seat) || rec.seat.endsWith("@system"))
            return err("bad_request", `Invalid seat address: ${rec.seat}`, 400);
          const existing = this.db.getSeat(rec.seat);
          if (existing?.reserved) return err("seat_in_use", `Seat ${rec.seat} is reserved`, 409);
          if (existing?.pid && isPidAlive(existing.pid) && !pidReused(existing) && this.peers.owns(existing))
            return err("seat_in_use", `Seat ${rec.seat} has a live process`, 409);
          rec.via = "seat";
        } else {
          const verified = !!rec.pid && !!rec.startedAt && getProcessInfo(rec.pid)?.startedAt === rec.startedAt;
          const reusable = (s: StoredSeat) => this.peers.owns(s) && s.via === "derived" && !s.reserved
            && (!s.machine || s.machine === machine) && (!s.pid || !isPidAlive(s.pid) || pidReused(s))
            && (!rec.session || s.session !== rec.session || verified);
          if (rec.session && verified) {
            const prior = this.db.sessionRows(rec.cli, rec.session).find(reusable);
            if (prior) { rec.seat = prior.seat; tookOver = true; }
          }
          const group = deriveGroup(rec.cwd || "");
          for (let n = 1; n < 10_000 && !rec.seat; n++) {
            const candidate = `${deriveSeatName(rec.cli || "agent", n)}@${group}`;
            const ex = this.db.getSeat(candidate);
            if (ex?.reserved) return err("seat_in_use", `Seat ${candidate} is reserved`, 409);
            if (!ex || reusable(ex)) { rec.seat = candidate; tookOver = !!ex; }
          }
          rec.via = "derived";
        }
      } else {
        if (!rec.seat || !isValidSeat(rec.seat)) return err("bad_request", `Invalid seat address: ${rec.seat}`, 400);
        if (rec.seat.endsWith("@system")) return err("not_member", "Cannot join @system", 403);
        rec.via = "join";
        if (Array.isArray(rec.pids) && rec.pids.length > 0) {
          for (const oldRow of rec.pids.flatMap(pid => this.db.localPid(pid))) {
            const sameHost = !oldRow.machine || oldRow.machine === machine;
            if (!this.peers.owns(oldRow) || oldRow.seat === rec.seat || !oldRow.pid || pidReused(oldRow) || !sameHost) continue;
            if (!rec.session && oldRow.session) rec.session = oldRow.session;
            offlineSeats.push(oldRow.seat);
          }
        }
      }
      if (rec.seat && isValidSeat(rec.seat)) {
        const home = `@${rec.seat.split("@")[1]}`;
        if (this.addsMember(home, rec.seat)) return err("group_full", `Group ${home} is full`, 409);
      }
      const current = rec.seat && this.db.getSeat(rec.seat);
      if (current && !this.peers.owns(current)) return err("seat_in_use", `Seat ${rec.seat} is held on the other machine`, 409);
      const now = new Date().toISOString();
      const stored = this.mutate(rec.seat, () => {
        offlineSeats.forEach((oldSeat) => this.db.markOffline(oldSeat, now));
        this.db.upsertSeat({ ...rec, ownerHub: this.peers.hubId });
        this.db.deliverPending(rec.seat, now);
      });
      if (stored instanceof Response) return stored;
      offlineSeats.forEach((oldSeat) => { this.clearSeat(oldSeat); this.peers.syncSeat(oldSeat); });
      this.clearSeat(stored.seat);
      if (rec.hook) this.pendingJoinNotice.set(stored.seat, { tookOver });
      return this.joinResult(stored);
    }

    if (route === "GET /v0/who") {
      if (params.has("start")) {
        const held = this.heldProcess({ pid: positiveInt(params.get("pid")), startedAt: params.get("start") }, os.hostname());
        return Response.json({ seats: held ? [held] : [], topics: {} });
      }
      const showAll = params.get("all") === "1";
      const fsSeat = showAll ? null : params.get("seat");
      const fsGrp = showAll ? null : params.get("group");
      const candidates = fsSeat ? [this.db.getSeat(fsSeat)] : this.db.listSeats();
      const rows = candidates.filter((r): r is StoredSeat => !!r && (!fsGrp || (r.groups || []).includes(fsGrp)));
      const seats = rows.map((s) => ({ ...s, ...this.resolvePresence(s.seat, s), unread: this.db.countUnreadForSeat(s.seat) }));
      if (!showAll) return Response.json({ seats, topics: this.db.listTopics() });
      const [local, peerMachines] = await Promise.all([this.machineScan(), this.peers.askScans()]);
      return Response.json({ seats, topics: this.db.listTopics(), machines: [{ machine: os.hostname(), link: "local", answered: local.answered, seen: local.seen }, ...peerMachines] });
    }

    if (req.method === "GET" && pathname.startsWith("/v0/receipts/")) {
      const messageId = decodeURIComponent(pathname.slice("/v0/receipts/".length));
      const refused = this.peers.refused(messageId);
      const unresolvedPeers = this.peers.unresolved(messageId);
      return Response.json({ messageId, receipts: this.db.getReceipts(messageId), waitingFor: this.peers.waiting(messageId), ...(refused.length ? { refused } : {}), ...(unresolvedPeers.length ? { unresolvedPeers } : {}) });
    }

    if (route === "GET /v0/whoami") {
      const pids = (params.get("pids") || "").split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0).slice(0, 64);
      const match = this.lookupProcess(pids.map(pid => getProcessInfo(pid) ?? { pid, exe: "" }));
      if (match) return Response.json({ seat: match.seat, epoch: match.epoch });
      return err("unknown_address", "No live seat for parent pids", 404);
    }

    const seat = isGet ? (params.get("seat") || "") : String(body.seat || body.from || "");
    const epoch = isGet ? Number(params.get("epoch")) : Number(body.epoch);
    const authErr = this.checkEpoch(seat, epoch);
    if (authErr) return authErr;

    if (route === "POST /v0/leave") {
      this.db.tx(() => this.db.deleteSeat(seat));
      this.peers.tombstone(seat, epoch);
      this.clearSeat(seat);
      return Response.json({ ok: true });
    }

    if (route === "POST /v0/groups/join" || route === "POST /v0/groups/leave") {
      const group = String(body.group || "");
      if (!isValidGroup(group)) return err("bad_request", `Invalid group: ${group}`, 400);
      const join = pathname.endsWith("/join");
      if (!join && group === "@" + seat.split("@")[1]) return err("bad_request", "Cannot leave home group", 400);
      if (join && group === "@system") return err("not_member", "Cannot join @system", 403);
      if (join && this.addsMember(group, seat)) return err("group_full", `Group ${group} is full`, 409);
      const row = this.mutate(seat, () => this.db.changeGroup(seat, group, join));
      if (row instanceof Response) return row;
      return Response.json({ ok: true, row, topic: join ? this.db.getTopic(group) : undefined });
    }

    if (route === "POST /v0/send") return this.handleSend({ ...body, from: seat } as SendBody);

    if (route === "GET /v0/unread") {
      this.db.touchSeat(seat);
      return Response.json({ messages: this.db.getUnreadForSeat(seat) });
    }

    if (route === "POST /v0/receipt") {
      const ev = body.event, ids = body.messageIds, atRaw = body.at;
      if ((ev !== "delivered" && ev !== "notified" && ev !== "read") || !Array.isArray(ids)
        || ids.some((id) => typeof id !== "string") || (atRaw !== undefined && !isTimestamp(atRaw))) return err("bad_request", "bad receipt", 400);
      const at = atRaw ?? new Date().toISOString();
      this.db.tx(() => ids.forEach((id) => this.db.mark(ev, id, seat, at as string)));
      if (ev === "read") { this.trimHolds(seat); this.emitEvent(seat, { type: "read", seat, unread: this.db.countUnreadForSeat(seat), at }); }
      return Response.json({ ok: true });
    }

    if (route === "GET /v0/wait") {
      const mode = params.get("mode") || "listener";
      if (mode !== "listener" && mode !== "hold") return err("bad_request", `Invalid wait mode: ${mode}`, 400);
      const timeoutSec = this.parseTimeout(params.get("timeout"));
      if (typeof timeoutSec !== "number") return timeoutSec;
      const hookName = params.get("hook");
      const hookPid = positiveInt(params.get("pid"));
      if (hookName) {
        const bound = this.resolveHookSeat(params);
        if (!bound || bound.seat !== seat || !(hookName === "listener"
          ? bound.cli === "claude" && mode === "listener"
          : continuesTurn(hookName) && hookCanShow(bound.cli, hookName))) return closed();
      }
      this.db.touchSeat(seat);
      if (this.waiters.has(seat) || req.signal.aborted) return new Response(null, { status: 204 });
      const pending: Waiter = { epoch, finish: () => {}, ...(hookName ? { hook: { event: hookName, pid: hookPid } } : {}) };
      const ready = this.answerWait(seat, pending);
      if (ready) return ready;
      this.db.setWake(seat, mode);
      return new Promise<Response>((resolve) => {
        const finish = (response?: Response) => {
          clearTimeout(timer);
          req.signal.removeEventListener("abort", cancel);
          this.waiters.delete(seat);
          resolve(response ?? new Response(null, { status: 204 }));
        };
        const cancel = () => { this.db.setWake(seat, "none"); finish(); };
        const timer = setTimeout(cancel, timeoutSec * 1000);
        req.signal.addEventListener("abort", cancel, { once: true });
        this.waiters.set(seat, { ...pending, finish });
      });
    }

    if (route === "GET /v0/history") {
      const after = params.get("sinceRead") === "1" ? this.db.getHighestReadSeq(seat) : Number(params.get("after") || "0");
      return Response.json({ messages: this.db.getHistory(seat, params.get("with") || undefined, after, Number(params.get("limit") || "100")) });
    }

    if (route === "POST /v0/presence" || route === "POST /v0/away") {
      if (route === "POST /v0/away") {
        const reason = body.reason == null ? null : String(body.reason);
        if (reason && Buffer.byteLength(reason) > 4096) return err("too_large", "Away reason exceeds 4,096 bytes", 413);
        if (reason != null && (typeof body.reason !== "string" || !oneLine(reason))) return err("bad_request", "Away reason must be a single line of at most 4,096 bytes", 400);
        const result = this.mutate(seat, () => this.db.setAway(seat, reason));
        if (result instanceof Response) return result;
        return Response.json({ ok: true });
      }
      if (body.state !== undefined && !["idle","working","blocked","unknown","offline"].includes(String(body.state))
          || body.since !== undefined && !isTimestamp(body.since)
          || body.n !== undefined && (!Number.isSafeInteger(body.n) || Number(body.n) < 0))
        return err("bad_request", "Invalid presence", 400);
      const result = this.mutate(seat, () => this.db.updatePresence(seat, body.state as State, body.since as string, body.source as string, body.n as number, body.hook as string, body.model as string));
      if (result instanceof Response) return result;
      return Response.json({ ok: true });
    }

    if (route === "POST /v0/topic") {
      const group = String(body.group || ""), topic = body.topic == null ? "" : String(body.topic);
      if (Buffer.byteLength(topic) > 4096) return err("too_large", "Topic exceeds 4,096 bytes", 413);
      if (!isValidGroup(group) || body.topic != null && (typeof body.topic !== "string" || !oneLine(topic))) return err("bad_request", !isValidGroup(group) ? `Invalid group: ${group}` : "Topic must be a single line of at most 4,096 bytes", 400);
      if (!(this.db.getSeat(seat)?.groups || []).includes(group))
        return err("not_member", `${seat} is not a member of ${group}`, 403);
      this.db.setTopic(group, topic);
      this.peers.syncTopic(group);
      return Response.json({ ok: true });
    }

    return err("bad_request", `Unknown route: ${pathname}`, 404);
  }

  private acquireHomeLock(home: string): void {
    const dir = path.join(home, "hub.lock");
    const pidFile = path.join(dir, "pid");
    ensureDir(dir);
    const lockPath = path.join(dir, "lock.db");
    for (let tries = 0; tries < 50; tries++) {
      const lockDb = new Database(lockPath, { create: true });
      attempt(() => fs.chmodSync(lockPath, 0o600));
      try {
        lockDb.exec(`PRAGMA busy_timeout = 0; PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner (pid INTEGER); DELETE FROM owner; INSERT INTO owner VALUES (${process.pid}); COMMIT;`);
      } catch {
        lockDb.close();
        const holder = Number(attempt(() => fs.readFileSync(pidFile, "utf8")));
        if (holder > 0 && isPidAlive(holder)) break;
        Bun.sleepSync(20);
        continue;
      }
      try {
        const tmp = path.join(dir, `pid.tmp.${process.pid}`);
        fs.writeFileSync(tmp, String(process.pid));
        fs.renameSync(tmp, pidFile);
      } catch (e) {
        attempt(() => fs.unlinkSync(pidFile));
        lockDb.close();
        throw e;
      }
      this.lockDb = lockDb;
      return;
    }
    throw new Error(`Hub already running on ${home}`);
  }

  private releaseHomeLock(): void {
    if (!this.lockDb) return;
    attempt(() => fs.unlinkSync(path.join(this.paths.home, "hub.lock", "pid")));
    this.lockDb.close();
    this.lockDb = null;
  }

  private async machineScan() {
    try {
      const cmd = [process.execPath, path.resolve(import.meta.dir, "../cli.ts"), "scan", "--json"];
      const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", timeout: 1000, env: { ...process.env, TALKYAI_HOME: this.paths.home } });
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      if (code === 0 && Buffer.byteLength(out) <= FRAME_LIMIT) {
        const { seen } = JSON.parse(out);
        if (Array.isArray(seen) && seen.length <= 1000) return { answered: true, seen };
      }
    } catch { /* No answer from the scanner. */ }
    return { answered: false, seen: [] };
  }

  async start(): Promise<void> {
    const { home, sock, db } = this.paths = getPaths();
    const prevUmask = process.umask(0o077);
    try {
      this.acquireHomeLock(home);
      this.db = new HubDb(db);
      this.peers = new PeerEngine(this.db, {
        wake: (seat) => this.flushWaiters(seat),
        event: (seat, msg, seq, notified) => this.emitMsgEvent(seat, msg, seq, notified ? "notified" : undefined),
        online: row => this.resolvePresence(row.seat, row).state !== "offline", drop: (seat) => this.clearSeat(seat),
        note: (seat, tookOver) => this.pendingJoinNotice.set(seat, { tookOver }),
        scan: () => this.machineScan(),
      });
      fs.chmodSync(db, 0o600);
      if (fs.existsSync(sock)) {
        const live = await fetch("http://localhost/v0/health", { unix: sock }).catch(() => null);
        if (live?.ok) throw new Error(`Hub already running on ${sock}`);
        attempt(() => fs.unlinkSync(sock));
      }
      const fetchRoute = (req: Request) => this.route(req, new URL(req.url)).catch((e) =>
        err("internal", e instanceof Error ? e.message : String(e), 500));
      this.server = Bun.serve({ unix: sock, idleTimeout: 0, fetch: fetchRoute });
      fs.chmodSync(sock, 0o600);
      this.peers.resume();
    } catch (e) {
      this.releaseHomeLock();
      throw e;
    } finally {
      process.umask(prevUmask);
    }
  }

  stop(): void {
    this.waiters.forEach((waiter) => waiter.finish());
    this.eventSubs.forEach((sub) => sub.close());
    this.eventSubs.clear();
    if (this.server) {
      this.server.stop(true);
      attempt(() => fs.unlinkSync(this.paths.sock));
      this.server = null;
    }
    this.peers?.closeAll();
    this.db?.close();
    this.releaseHomeLock();
  }
}
