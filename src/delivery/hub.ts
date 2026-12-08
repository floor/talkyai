import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFile, ensureDir, formatMessageLine, getPaths } from "./config.ts";
import { HubDb } from "./db.ts";
import { Notifier } from "./notify.ts";
import { getPresenceApi } from "./presence-bridge.ts";
import type { Message, Presence, SendRecipientResult } from "./types.ts";

interface Waiter {
  seat: string;
  resolve: (messages: Array<Message & { seq: number }>) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class TalkingHub {
  private db: HubDb;
  private notifier: Notifier;
  private waiters = new Map<string, Waiter[]>();
  private server: ReturnType<typeof Bun.serve> | null = null;
  private readWatcher: fs.FSWatcher | null = null;
  private readyWatcher: fs.FSWatcher | null = null;
  private readySweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    const paths = getPaths();
    ensureDir(paths.home);
    ensureDir(paths.seatsDir);
    ensureDir(paths.presenceDir);
    ensureDir(paths.unreadDir);
    ensureDir(paths.readyDir);
    ensureDir(paths.readDir);
    this.db = new HubDb(paths.db);
    this.notifier = new Notifier(this.db);
  }

  private dropReadyForSeat(seat: string): void {
    const readySeatDir = path.join(getPaths().readyDir, seat);
    if (!fs.existsSync(readySeatDir)) return;
    const oldDir = path.join(
      getPaths().readyDir,
      `.old-${seat}-${process.pid}-${Date.now()}`,
    );
    try {
      fs.renameSync(readySeatDir, oldDir);
      fs.rmSync(oldDir, { recursive: true, force: true });
    } catch {
      try {
        fs.rmSync(readySeatDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  private writeReadyForSeat(seat: string): void {
    const msgs = this.db.getUnreadForSeat(seat);
    if (msgs.length === 0) {
      this.dropReadyForSeat(seat);
      return;
    }

    const { readyDir } = getPaths();
    ensureDir(readyDir);
    const tmpDir = path.join(
      readyDir,
      `.tmp-${seat}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    fs.mkdirSync(tmpDir, { recursive: true });

    const lines = msgs.map((m) => formatMessageLine(m)).join("\n");
    const ids = msgs.map((m) => `${m.seq}-${m.messageId}.json`).join("\n") + "\n";

    for (const ev of ["PostToolUse", "UserPromptSubmit", "BeforeAgent", "AfterTool"]) {
      fs.writeFileSync(
        path.join(tmpDir, `${ev}.json`),
        JSON.stringify({
          hookSpecificOutput: { hookEventName: ev, additionalContext: lines },
        }) + "\n",
        "utf8",
      );
    }
    fs.writeFileSync(
      path.join(tmpDir, "Stop.json"),
      JSON.stringify({ decision: "block", reason: lines }) + "\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmpDir, "AfterAgent.json"),
      JSON.stringify({ decision: "deny", reason: lines }) + "\n",
      "utf8",
    );
    fs.writeFileSync(path.join(tmpDir, "ids"), ids, "utf8");

    const readySeatDir = path.join(readyDir, seat);
    if (fs.existsSync(readySeatDir)) {
      this.dropReadyForSeat(seat);
    }
    fs.renameSync(tmpDir, readySeatDir);
  }

  private reconcileReady(): void {
    const { readyDir, unreadDir, readDir } = getPaths();
    if (!fs.existsSync(readyDir)) return;

    for (const entry of fs.readdirSync(readyDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;

      const takenMatch = entry.name.match(/^(.+)\.taken\.(\d+)$/);
      if (takenMatch) {
        const seat = takenMatch[1];
        const takenDir = path.join(readyDir, entry.name);
        let readAt = new Date().toISOString();
        try {
          readAt = fs.statSync(takenDir).ctime.toISOString();
        } catch {
          // use now
        }
        const idsPath = path.join(takenDir, "ids");
        if (fs.existsSync(idsPath)) {
          const idFiles = fs
            .readFileSync(idsPath, "utf8")
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean);
          const seatUnreadDir = path.join(unreadDir, seat);
          const seatReadDir = path.join(readDir, seat);
          ensureDir(seatReadDir);
          for (const f of idFiles) {
            const dash = f.indexOf("-");
            if (dash > 0 && f.endsWith(".json")) {
              const messageId = f.slice(dash + 1, -".json".length);
              if (messageId) {
                this.db.markRead(messageId, seat, readAt);
              }
            }
            const src = path.join(seatUnreadDir, f);
            const dst = path.join(seatReadDir, f);
            try {
              if (fs.existsSync(src)) fs.renameSync(src, dst);
            } catch {
              // ignore
            }
          }
        }
        try {
          fs.rmSync(takenDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
        if (this.db.countUnreadForSeat(seat) === 0) {
          this.notifier.clearSeat(seat);
          this.dropReadyForSeat(seat);
        } else {
          this.writeReadyForSeat(seat);
        }
        continue;
      }

      const printingMatch = entry.name.match(/^(.+)\.printing\.(\d+)$/);
      if (printingMatch) {
        const seat = printingMatch[1];
        const printingDir = path.join(readyDir, entry.name);
        try {
          const ageMs = Date.now() - fs.statSync(printingDir).ctimeMs;
          if (ageMs > 10_000) {
            const readySeatDir = path.join(readyDir, seat);
            if (!fs.existsSync(readySeatDir) && this.db.countUnreadForSeat(seat) > 0) {
              fs.renameSync(printingDir, readySeatDir);
            } else {
              fs.rmSync(printingDir, { recursive: true, force: true });
            }
          }
        } catch {
          // ignore
        }
      }
    }
  }

  private reconcileReadForSeat(seat: string): void {
    this.reconcileReady();
    const seatReadDir = path.join(getPaths().readDir, seat);
    if (!fs.existsSync(seatReadDir)) return;
    const files = fs
      .readdirSync(seatReadDir)
      .filter((f) => f.endsWith(".json") && !f.startsWith("."));
    if (files.length === 0) return;

    for (const f of files) {
      const full = path.join(seatReadDir, f);
      let messageId = "";
      let readAt = new Date().toISOString();
      try {
        const st = fs.statSync(full);
        readAt = st.mtime.toISOString();
      } catch {
        // use now
      }
      const dash = f.indexOf("-");
      if (dash > 0) {
        messageId = f.slice(dash + 1, -".json".length);
      }
      if (!messageId) {
        try {
          const parsed = JSON.parse(fs.readFileSync(full, "utf8")) as { messageId?: string };
          messageId = parsed.messageId || "";
        } catch {
          // ignore
        }
      }
      if (messageId) {
        this.db.markRead(messageId, seat, readAt);
      }
      try {
        fs.unlinkSync(full);
      } catch {
        // ignore
      }
    }

    if (this.db.countUnreadForSeat(seat) === 0) {
      this.notifier.clearSeat(seat);
      this.dropReadyForSeat(seat);
    } else {
      this.writeReadyForSeat(seat);
    }
  }

  private reconcileAllRead(): void {
    this.reconcileReady();
    const { readDir } = getPaths();
    if (!fs.existsSync(readDir)) return;
    for (const entry of fs.readdirSync(readDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        this.reconcileReadForSeat(entry.name);
      }
    }
  }

  private removeUnreadFiles(seat: string, messages: Array<Message & { seq: number }>): void {
    const seatDir = path.join(getPaths().unreadDir, seat);
    if (!fs.existsSync(seatDir)) return;
    for (const m of messages) {
      const target = path.join(seatDir, `${m.seq}-${m.messageId}.json`);
      try {
        if (fs.existsSync(target)) fs.unlinkSync(target);
      } catch {
        // ignore
      }
    }
  }

  private readAndMarkAllUnread(seat: string): Array<Message & { seq: number }> {
    this.reconcileReadForSeat(seat);
    const msgs = this.db.getUnreadForSeat(seat);
    if (msgs.length > 0) {
      const now = new Date().toISOString();
      for (const m of msgs) {
        this.db.markRead(m.messageId, seat, now);
      }
      this.removeUnreadFiles(seat, msgs);
    }
    this.dropReadyForSeat(seat);
    this.notifier.clearSeat(seat);
    return msgs;
  }

  private flushWaiters(seat: string): boolean {
    const list = this.waiters.get(seat);
    if (!list || list.length === 0) return false;
    this.reconcileReadForSeat(seat);
    const msgs = this.db.getUnreadForSeat(seat);
    if (msgs.length === 0) return false;
    const waiter = list.shift()!;
    if (list.length === 0) this.waiters.delete(seat);
    clearTimeout(waiter.timer);
    waiter.resolve(msgs);
    return true;
  }

  private async resolveRecipients(to: string, from: string): Promise<string[]> {
    if (!to.startsWith("@")) return [to];
    const group = to.slice(1);
    const presApi = await getPresenceApi();
    return presApi
      .seats()
      .filter((s) => {
        if (s.seat === from) return false;
        const at = s.seat.lastIndexOf("@");
        return at > 0 && s.seat.slice(at + 1) === group;
      })
      .map((s) => s.seat);
  }

  private async handleSend(body: {
    from: string;
    to: string;
    text: string;
    contextId?: string;
    replyTo?: string | null;
  }) {
    const messageId = crypto.randomUUID();
    const sentAt = new Date().toISOString();
    const msg: Message = {
      messageId,
      contextId: body.contextId || messageId,
      from: body.from,
      to: body.to,
      text: body.text,
      sentAt,
      replyTo: body.replyTo ?? null,
    };

    const seq = this.db.insertMessage(msg);
    const recipients = await this.resolveRecipients(body.to, body.from);
    const presApi = await getPresenceApi();
    const allSeats = presApi.seats();
    const results: SendRecipientResult[] = [];

    for (const seat of recipients) {
      this.db.upsertReceiptSent(messageId, seat, seq, sentAt);
      const seatRec = allSeats.find((s) => s.seat === seat);
      const p: Presence = await presApi.presence(seat);

      let receipt = "sent";
      let push = "none";

      if (seatRec) {
        const unreadPath = path.join(getPaths().unreadDir, seat, `${seq}-${messageId}.json`);
        atomicWriteFile(unreadPath, JSON.stringify({ ...msg, seq }, null, 2) + "\n");
        const deliveredAt = new Date().toISOString();
        this.db.markDelivered(messageId, seat, deliveredAt);
        receipt = "delivered";
      }

      if (this.flushWaiters(seat)) {
        push = "wait";
      } else {
        if (seatRec) {
          this.writeReadyForSeat(seat);
        }
        if (p.state === "offline" || !seatRec) {
          push = "offline";
        } else if (p.state === "idle" || p.state === "unknown") {
          void this.notifier.notifyImmediate(seat);
          push = "notify";
        } else if (p.state === "working" || p.state === "blocked") {
          void this.notifier.subscribeForIdle(seat);
          push = `subscribe(${p.state})`;
        }
      }

      results.push({
        seat,
        state: p.state,
        since: p.since,
        source: p.source,
        receipt,
        push,
      });
    }

    return { messageId, seq, sentAt, recipients: results };
  }

  async start(): Promise<void> {
    const { sock } = getPaths();
    if (fs.existsSync(sock)) {
      try {
        const res = await fetch("http://localhost/health", { unix: sock });
        if (res.ok) {
          throw new Error(`Hub already running on ${sock}`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Hub already running")) {
          throw err;
        }
        try {
          fs.unlinkSync(sock);
        } catch {
          // ignore
        }
      }
    }

    this.server = Bun.serve({
      unix: sock,
      fetch: async (req) => {
        const url = new URL(req.url);
        try {
          if (req.method === "GET" && url.pathname === "/health") {
            return Response.json({ ok: true });
          }

          if (req.method === "POST" && url.pathname === "/join") {
            const rec = await req.json();
            const presApi = await getPresenceApi();
            presApi.register(rec);
            return Response.json({ ok: true, seat: rec.seat });
          }

          if (req.method === "POST" && url.pathname === "/send") {
            const body = await req.json();
            const res = await this.handleSend(body);
            return Response.json(res);
          }

          if (req.method === "GET" && url.pathname === "/unread") {
            const seat = url.searchParams.get("seat") || "";
            if (!seat) return Response.json({ error: "missing seat" }, { status: 400 });
            const peek = url.searchParams.get("peek") === "1";
            if (peek) this.reconcileReadForSeat(seat);
            const messages = peek
              ? this.db.getUnreadForSeat(seat)
              : this.readAndMarkAllUnread(seat);
            return Response.json({ messages });
          }

          if (req.method === "POST" && url.pathname === "/ack") {
            const body = (await req.json()) as { seat: string; messageIds?: string[] };
            if (!body.seat) return Response.json({ error: "missing seat" }, { status: 400 });
            this.reconcileReadForSeat(body.seat);
            const allUnread = this.db.getUnreadForSeat(body.seat);
            const targetSet = body.messageIds ? new Set(body.messageIds) : null;
            const toAck = targetSet
              ? allUnread.filter((m) => targetSet.has(m.messageId))
              : allUnread;
            if (toAck.length > 0) {
              const now = new Date().toISOString();
              for (const m of toAck) {
                this.db.markRead(m.messageId, body.seat, now);
              }
              this.removeUnreadFiles(body.seat, toAck);
            }
            if (this.db.countUnreadForSeat(body.seat) === 0) {
              this.notifier.clearSeat(body.seat);
              this.dropReadyForSeat(body.seat);
            } else {
              this.writeReadyForSeat(body.seat);
            }
            return Response.json({ ok: true, count: toAck.length });
          }

          if (req.method === "GET" && url.pathname === "/wait") {
            const seat = url.searchParams.get("seat") || "";
            const timeoutSec = Number(url.searchParams.get("timeout") || "30");
            if (!seat) return Response.json({ error: "missing seat" }, { status: 400 });

            this.reconcileReadForSeat(seat);
            const existing = this.db.getUnreadForSeat(seat);
            if (existing.length > 0) {
              return Response.json({ messages: existing });
            }

            const messages = await new Promise<Array<Message & { seq: number }>>((resolve) => {
              const list = this.waiters.get(seat) || [];
              const timer = setTimeout(() => {
                const cur = this.waiters.get(seat);
                if (cur) {
                  const idx = cur.indexOf(waiter);
                  if (idx >= 0) cur.splice(idx, 1);
                  if (cur.length === 0) this.waiters.delete(seat);
                }
                resolve([]);
              }, Math.max(1, timeoutSec) * 1000);
              const waiter: Waiter = { seat, resolve, timer };
              list.push(waiter);
              this.waiters.set(seat, list);
            });
            return Response.json({ messages });
          }

          if (req.method === "GET" && url.pathname === "/who") {
            this.reconcileAllRead();
            const presApi = await getPresenceApi();
            const seatRecs = presApi.seats();
            const entries = await Promise.all(
              seatRecs.map(async (s) => {
                const p = await presApi.presence(s.seat);
                const unread = this.db.countUnreadForSeat(s.seat);
                return { ...p, unread };
              }),
            );
            return Response.json({ seats: entries });
          }

          if (req.method === "GET" && url.pathname.startsWith("/receipts/")) {
            this.reconcileAllRead();
            const messageId = decodeURIComponent(url.pathname.slice("/receipts/".length));
            const receipts = this.db.getReceipts(messageId);
            return Response.json({ messageId, receipts });
          }

          return Response.json({ error: "not found" }, { status: 404 });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return Response.json({ error: msg }, { status: 500 });
        }
      },
    });
    this.reconcileAllRead();
    try {
      this.readyWatcher = fs.watch(getPaths().readyDir, () => {
        this.reconcileReady();
      });
    } catch {
      // fallback to timer/request-time reconciliation
    }
    this.readySweepTimer = setInterval(() => this.reconcileReady(), 5000);
    try {
      this.readWatcher = fs.watch(getPaths().readDir, { recursive: true }, (_event, filename) => {
        if (!filename) {
          this.reconcileAllRead();
          return;
        }
        const seat = filename.split(path.sep)[0];
        if (seat && !seat.startsWith(".")) {
          this.reconcileReadForSeat(seat);
        }
      });
    } catch {
      // fallback to request-time reconciliation
    }
  }

  stop(): void {
    if (this.readySweepTimer) {
      clearInterval(this.readySweepTimer);
      this.readySweepTimer = null;
    }
    if (this.readyWatcher) {
      try {
        this.readyWatcher.close();
      } catch {
        // ignore
      }
      this.readyWatcher = null;
    }
    if (this.readWatcher) {
      try {
        this.readWatcher.close();
      } catch {
        // ignore
      }
      this.readWatcher = null;
    }
    this.notifier.shutdown();
    for (const list of this.waiters.values()) {
      for (const w of list) {
        clearTimeout(w.timer);
        w.resolve([]);
      }
    }
    this.waiters.clear();
    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
    this.db.close();
    const { sock } = getPaths();
    try {
      if (fs.existsSync(sock)) fs.unlinkSync(sock);
    } catch {
      // ignore
    }
  }
}
