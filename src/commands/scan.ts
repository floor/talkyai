import * as os from "node:os";
import { basename } from "node:path";
import { attempt } from "../shared/config.ts";
import { deriveGroup } from "../delivery/hub.ts";
import { fail, hubFetch } from "../delivery/client.ts";
import { getProcessInfo, processDirectory, processIds, recogniseCli } from "../shared/proc.ts";
import type { SeatRecord, State } from "../shared/types.ts";

export interface SeenSession { cli: string; pid: number; cwd: string; startedAt: string; suggestedSeat: string }

export async function runScan(argv: string[]): Promise<number> {
  const pids = attempt(processIds), uid = process.getuid!();
  if (!pids) return fail("scan failed: unable to read process table");
  const extra = new Set((process.env.TALKY_SCAN_EXTRA || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  const entries = new Map<number, { pid: number; ppid: number; cli: string; startedAt: string; cwd: string }>();
  for (const pid of pids) {
    const info = getProcessInfo(pid, uid);
    if (!info?.exe) continue;
    const base = basename(info.exe).toLowerCase(), cli = recogniseCli(info.exe) ?? (extra.has(base) ? base : null);
    if (cli) entries.set(pid, { pid, ppid: info.ppid, cli, startedAt: info.startedAt ?? "", cwd: processDirectory(pid) });
  }
  const machine = os.hostname();
  const seats = await hubFetch<{ seats: (SeatRecord & { state: State })[] }>("/v0/who").then((res) => res.seats).catch(() => []);
  const joined = new Set(seats.filter((s) => (!s.machine || s.machine === machine) && s.state !== "offline").map((s) => s.pid));
  const seen: SeenSession[] = [];
  for (const { pid, ppid, cli, startedAt, cwd } of entries.values()) {
    if (entries.get(ppid)?.cli === cli || joined.has(pid)) continue;
    seen.push({ cli, pid, cwd, startedAt, suggestedSeat: `${cli}@${deriveGroup(cwd)}` });
  }
  if (argv.includes("--json")) { console.log(JSON.stringify({ seen })); return 0; }
  if (!seen.length) { console.log("No unjoined agent sessions seen."); return 0; }
  for (const session of seen) {
    console.log(`${session.cli}  pid=${session.pid}  cwd=${session.cwd}  startedAt=${session.startedAt}  seen, not joined`);
    console.log(`  talky join ${session.suggestedSeat}   |   talky install ${session.cli}`);
  }
  return 0;
}
