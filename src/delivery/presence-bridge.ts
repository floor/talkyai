import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFile, ensureDir, getPaths } from "./config.ts";
import type { Presence, PresenceApi, SeatRecord, State } from "./types.ts";

let cachedPresenceModule: PresenceApi | null | undefined = undefined;

export async function getPresenceApi(): Promise<PresenceApi> {
  if (cachedPresenceModule) return cachedPresenceModule;
  const presenceIndexPath = path.resolve(import.meta.dir, "../presence/index.ts");
  if (fs.existsSync(presenceIndexPath)) {
    try {
      const mod = (await import(presenceIndexPath)) as PresenceApi;
      if (
        typeof mod.register === "function" &&
        typeof mod.seats === "function" &&
        typeof mod.presence === "function" &&
        typeof mod.subscribe === "function"
      ) {
        cachedPresenceModule = mod;
        return mod;
      }
    } catch {
      // Fall back to stub
    }
  }
  return stubPresenceApi;
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

const stubPresenceApi: PresenceApi = {
  register(rec: SeatRecord): void {
    const { seatsDir } = getPaths();
    ensureDir(seatsDir);
    atomicWriteFile(path.join(seatsDir, `${rec.seat}.json`), JSON.stringify(rec, null, 2) + "\n");
  },

  seats(): SeatRecord[] {
    const { seatsDir } = getPaths();
    if (!fs.existsSync(seatsDir)) return [];
    const out: SeatRecord[] = [];
    for (const entry of fs.readdirSync(seatsDir)) {
      if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
      const rec = readJsonSafe<SeatRecord>(path.join(seatsDir, entry));
      if (rec && rec.seat) out.push(rec);
    }
    return out.sort((a, b) => a.seat.localeCompare(b.seat));
  },

  async presence(seat: string): Promise<Presence> {
    const { seatsDir, presenceDir } = getPaths();
    const nowIso = new Date().toISOString();
    const seatRec = readJsonSafe<SeatRecord>(path.join(seatsDir, `${seat}.json`));
    if (!seatRec) {
      return { seat, state: "offline", since: nowIso, source: "none" };
    }

    const presPath = path.join(presenceDir, `${seat}.json`);
    const presFile = readJsonSafe<{ seat: string; state: State; since?: string }>(presPath);
    if (presFile && presFile.state) {
      let sinceIso = presFile.since || "";
      if (!sinceIso) {
        try {
          sinceIso = fs.statSync(presPath).mtime.toISOString();
        } catch {
          sinceIso = nowIso;
        }
      }
      const ageMs = Date.now() - Date.parse(sinceIso);
      if (!(presFile.state === "working" && Number.isFinite(ageMs) && ageMs > 120_000)) {
        return {
          seat,
          state: presFile.state,
          since: sinceIso || nowIso,
          source: "hook",
          cli: seatRec.cli,
          pane: seatRec.pane,
        };
      }
    }

    return {
      seat,
      state: "unknown",
      since: seatRec.joinedAt || nowIso,
      source: "none",
      cli: seatRec.cli,
      pane: seatRec.pane,
    };
  },

  subscribe(seat: string, cb: (p: Presence) => void): () => void {
    let stopped = false;
    let lastState: State | null = null;
    const poll = async () => {
      if (stopped) return;
      const p = await stubPresenceApi.presence(seat);
      if (stopped) return;
      if (lastState !== null && p.state !== lastState) {
        cb(p);
      }
      lastState = p.state;
    };
    void poll();
    const timer = setInterval(() => void poll(), 2000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  },
};
