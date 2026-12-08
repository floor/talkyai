import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFile, ensureDir, getPaths } from "../delivery/config.ts";
import type { Presence, SeatRecord, State } from "../delivery/types.ts";

export type { Presence, SeatRecord, State };

function readJsonSafe<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists even if owned by another user
    return code === "EPERM";
  }
}

export function register(rec: SeatRecord): void {
  const { seatsDir } = getPaths();
  ensureDir(seatsDir);
  atomicWriteFile(
    path.join(seatsDir, `${rec.seat}.json`),
    JSON.stringify(rec, null, 2) + "\n",
  );
}

export function seats(): SeatRecord[] {
  const { seatsDir } = getPaths();
  if (!fs.existsSync(seatsDir)) return [];
  const out: SeatRecord[] = [];
  for (const entry of fs.readdirSync(seatsDir)) {
    if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
    const rec = readJsonSafe<SeatRecord>(path.join(seatsDir, entry));
    if (rec && rec.seat) out.push(rec);
  }
  return out.sort((a, b) => a.seat.localeCompare(b.seat));
}

export async function presence(seat: string): Promise<Presence> {
  const { seatsDir, presenceDir } = getPaths();
  const nowIso = new Date().toISOString();
  const seatRec = readJsonSafe<SeatRecord>(path.join(seatsDir, `${seat}.json`));
  if (!seatRec) {
    return { seat, state: "offline", since: nowIso, source: "none" };
  }

  if (typeof seatRec.pid === "number" && seatRec.pid > 0 && !isPidAlive(seatRec.pid)) {
    return {
      seat,
      state: "offline",
      since: nowIso,
      source: "none",
      cli: seatRec.cli,
      pane: seatRec.pane,
    };
  }

  const presPath = path.join(presenceDir, `${seat}.json`);
  const presFile = readJsonSafe<{ seat: string; state: State; since?: string; event?: string }>(
    presPath,
  );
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
}

export function subscribe(seat: string, cb: (p: Presence) => void): () => void {
  const { presenceDir } = getPaths();
  ensureDir(presenceDir);

  let stopped = false;
  let lastState: State | null = null;
  let checking = false;

  const check = async () => {
    if (stopped || checking) return;
    checking = true;
    try {
      const p = await presence(seat);
      if (stopped) return;
      if (lastState !== null && p.state !== lastState) {
        cb(p);
      }
      lastState = p.state;
    } finally {
      checking = false;
    }
  };

  void check();

  let watcher: fs.FSWatcher | null = null;
  try {
    watcher = fs.watch(presenceDir, (_eventType, filename) => {
      if (!filename || filename === `${seat}.json`) {
        void check();
      }
    });
  } catch {
    // rely on interval fallback
  }

  const timer = setInterval(() => {
    const presPath = path.join(presenceDir, `${seat}.json`);
    if (!fs.existsSync(presPath) || lastState === "working") {
      void check();
    }
  }, 2000);

  return () => {
    stopped = true;
    clearInterval(timer);
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
    }
  };
}
