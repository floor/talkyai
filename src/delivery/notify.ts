import * as fs from "node:fs";
import * as path from "node:path";
import { ensureDir, getPaths } from "./config.ts";
import type { HubDb } from "./db.ts";
import { getPresenceApi } from "./presence-bridge.ts";
import type { Presence } from "./types.ts";

const PROMPT_TEXT = "talky: new message";

interface SeatNotifyState {
  timers: ReturnType<typeof setTimeout>[];
  unsubscribe: (() => void) | null;
  inFlight: boolean;
}

export class Notifier {
  private seatStates = new Map<string, SeatNotifyState>();

  constructor(private db: HubDb) {}

  private getState(seat: string): SeatNotifyState {
    let st = this.seatStates.get(seat);
    if (!st) {
      st = { timers: [], unsubscribe: null, inFlight: false };
      this.seatStates.set(seat, st);
    }
    return st;
  }

  clearSeat(seat: string): void {
    const st = this.seatStates.get(seat);
    if (!st) return;
    for (const t of st.timers) clearTimeout(t);
    st.timers = [];
    if (st.unsubscribe) {
      st.unsubscribe();
      st.unsubscribe = null;
    }
    st.inFlight = false;
  }

  hasUnread(seat: string): boolean {
    if (this.db.countUnreadForSeat(seat) > 0) return true;
    const seatUnreadDir = path.join(getPaths().unreadDir, seat);
    if (!fs.existsSync(seatUnreadDir)) return false;
    return fs.readdirSync(seatUnreadDir).some((f) => f.endsWith(".json") && !f.startsWith("."));
  }

  private async tryPtyWake(seat: string): Promise<boolean> {
    const runSock = path.join(getPaths().home, `run-${seat}.sock`);
    if (!fs.existsSync(runSock)) return false;
    try {
      const res = await fetch("http://localhost/wake", {
        method: "POST",
        unix: runSock,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: PROMPT_TEXT }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async sendWake(seat: string, attempt: number): Promise<boolean> {
    const st = this.getState(seat);
    if (st.inFlight) return false;
    st.inFlight = true;
    try {
      const { notifyLog, home } = getPaths();
      ensureDir(home);
      const ok = await this.tryPtyWake(seat);
      const now = new Date().toISOString();
      const logLine = `${now} seat=${seat} via=${ok ? "run" : "none"} attempt=${attempt}\n`;
      fs.appendFileSync(notifyLog, logLine, "utf8");
      if (ok) {
        this.db.markNotifiedAllUnread(seat, now);
      }
      return ok;
    } finally {
      st.inFlight = false;
    }
  }

  private scheduleRetries(seat: string): void {
    const st = this.getState(seat);
    if (st.timers.length > 0) return;

    const retryAt = (delayMs: number, attempt: number) =>
      setTimeout(async () => {
        if (!this.hasUnread(seat)) {
          this.clearSeat(seat);
          return;
        }
        const presApi = await getPresenceApi();
        const p = await presApi.presence(seat);
        if (p.state === "offline") {
          this.clearSeat(seat);
          return;
        }
        if (p.state === "idle" || p.state === "unknown") {
          await this.sendWake(seat, attempt);
        }
        if (attempt === 3) {
          this.clearSeat(seat);
        }
      }, delayMs);

    st.timers.push(retryAt(15_000, 2));
    st.timers.push(retryAt(45_000, 3));
  }

  async notifyImmediate(seat: string): Promise<void> {
    if (!this.hasUnread(seat)) {
      this.clearSeat(seat);
      return;
    }
    await this.sendWake(seat, 1);
    this.scheduleRetries(seat);
  }

  async subscribeForIdle(seat: string): Promise<void> {
    const st = this.getState(seat);
    if (st.unsubscribe) return;
    const presApi = await getPresenceApi();
    st.unsubscribe = presApi.subscribe(seat, (p: Presence) => {
      if (p.state === "idle") {
        if (st.unsubscribe) {
          st.unsubscribe();
          st.unsubscribe = null;
        }
        if (this.hasUnread(seat)) {
          void this.notifyImmediate(seat);
        }
      } else if (p.state === "offline") {
        this.clearSeat(seat);
      }
    });
  }

  shutdown(): void {
    for (const seat of [...this.seatStates.keys()]) {
      this.clearSeat(seat);
    }
  }
}
