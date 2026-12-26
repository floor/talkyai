import * as fs from "node:fs";
import * as os from "node:os";
import { extractAsFlag, fail, hubFetch, hubPost, options, resolveSeatAuth } from "../delivery/client.ts";
import { executableVersion, findNearestCliParent, getProcessInfo } from "../shared/proc.ts";
import type { SeatRecord } from "../shared/types.ts";
import { ensureHubRunning } from "./peer.ts";

export async function runJoin(argv: string[], out?: { seat?: string; quiet?: boolean }): Promise<number> {
  const { asSeat, rest: args } = extractAsFlag(argv);
  const { values, rest } = options(args, ["--cli", "--cli-version", "--pid", "--session", "--model"]);
  const isHook = rest.includes("--hook"), flag = rest.find((a) => a.startsWith("-") && a !== "--hook");
  if (flag) return fail(`Unknown flag: ${flag}`);
  const target = rest.find((a) => a && a !== "--hook") || "", cli = values["--cli"] ?? "unknown";
  const pid = Number(values["--pid"]) || undefined, model = values["--model"];
  let session = values["--session"], version = values["--cli-version"];

  if (isHook && process.env.TALKY_OFF === "1") return 0;

  if (!target && !isHook) return fail("Usage: talky join <name@group|@group> [--cli <cli>] [--cli-version <version>] [--pid <pid>] [--session <id>]");
  if (target.startsWith("@")) {
    const { seat, epoch } = await resolveSeatAuth(asSeat);
    const res = await hubPost<{ topic: string | null }>("/v0/groups/join", { seat, epoch, group: target });
    console.log(`${seat}  joined ${target}${res.topic ? `  topic=${res.topic}` : ""}`);
    return 0;
  }

  if (isHook && !session) {
    try {
      const st = fs.fstatSync(0);
      if (st.isFile() || st.isFIFO() || st.isSocket()) {
        const raw = await Promise.race([new Response(Bun.stdin.stream()).text(), Bun.sleep(15).then(() => "")]);
        const data = raw.trim().startsWith("{") ? JSON.parse(raw) : {};
        const sid = data.session_id;
        if (!version && typeof data.cli_version === "string") version = data.cli_version;
        if (typeof sid === "string" && sid.length > 0 && sid.length <= 128) session = sid;
      }
    } catch {}
  }

  const detectedParent = findNearestCliParent(pid ?? process.ppid);
  if (!isHook && !pid && !detectedParent.cli) return fail("Could not detect a CLI parent process; pass --pid <pid>");
  const resolvedPid = pid ?? detectedParent.pid;
  const info = getProcessInfo(resolvedPid);
  const startedAt = info?.startedAt;
  await ensureHubRunning();
  const held = isHook && resolvedPid && startedAt &&
    (await hubFetch<{ seats: SeatRecord[] }>(`/v0/who?pid=${resolvedPid}&start=${encodeURIComponent(startedAt)}`)).seats.length;
  const hookSeat = isHook && !held ? process.env.TALKY_SEAT || process.env.TALKYAI_SEAT || "" : "";
  const explicitCli = cli !== "auto" && cli !== "unknown";
  const resolvedCli =
    explicitCli && (!isHook || pid !== undefined)
      ? cli
      : detectedParent.cli || (cli !== "auto" ? cli : "unknown");

  const rec = {
    cliVersion: executableVersion(resolvedCli, info?.exe || "") || (resolvedCli === cli || cli === "auto" ? version : undefined),
    seat: isHook ? hookSeat : target, cli: resolvedCli, machine: os.hostname(), pid: resolvedPid,
    cwd: process.cwd(), joinedAt: new Date().toISOString(), via: isHook ? (hookSeat ? "seat" : "derived") : "join",
    ...(isHook ? { hook: true } : { pids: pid ? [pid] : detectedParent.pids }),
    session: session || undefined, model: model || undefined, startedAt: startedAt || undefined,
  };
  const res = await hubPost<{ row: SeatRecord; epoch: number; topic: string | null }>("/v0/join", rec);
  out && (out.seat = res.row.seat);
  if (!out?.quiet) console.log(
    `${res.row.seat}  epoch=${res.epoch}  pid=${res.row.pid}  cli=${res.row.cli}${res.topic ? `  topic=${res.topic}` : ""}`,
  );
  return 0;
}
