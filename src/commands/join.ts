import * as os from "node:os";
import { hubFetch } from "../delivery/client.ts";
import { getPresenceApi } from "../delivery/presence-bridge.ts";
import type { SeatRecord } from "../delivery/types.ts";

export async function runJoin(argv: string[]): Promise<number> {
  let seat = "";
  let cli = "unknown";
  let pid = process.ppid;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--cli" && i + 1 < argv.length) {
      cli = argv[++i];
    } else if (a.startsWith("--cli=")) {
      cli = a.slice("--cli=".length);
    } else if (a === "--pid" && i + 1 < argv.length) {
      pid = Number(argv[++i]) || process.ppid;
    } else if (a.startsWith("--pid=")) {
      pid = Number(a.slice("--pid=".length)) || process.ppid;
    } else if (a === "--pane" && i + 1 < argv.length) {
      i++; // ignore legacy --pane flag
    } else if (a.startsWith("--pane=")) {
      // ignore legacy --pane flag
    } else if (!a.startsWith("-") && !seat) {
      seat = a;
    }
  }

  if (!seat || !seat.includes("@")) {
    console.error("Usage: talky join <name@group> [--cli <cli>] [--pid <pid>]");
    return 1;
  }

  const rec: SeatRecord = {
    seat,
    cli,
    machine: os.hostname(),
    pid,
    cwd: process.cwd(),
    joinedAt: new Date().toISOString(),
  };

  try {
    await hubFetch("/join", {
      method: "POST",
      body: JSON.stringify(rec),
    });
  } catch {
    const presApi = await getPresenceApi();
    presApi.register(rec);
  }

  console.log(`${rec.seat}  pid=${rec.pid}  cli=${rec.cli}`);
  return 0;
}
