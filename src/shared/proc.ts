import * as fs from "node:fs";
import * as path from "node:path";
import { attempt } from "./config.ts";

export interface ProcInfo { pid: number; ppid: number; startedAt?: string; exe: string }
const KNOWN_CLIS = new Set(["claude", "codex", "grok", "agy", "cursor-agent"]);

export function executableVersion(cli: string, exe: string) {
  const match = /\/(claude|cursor-agent|agy|vibe)\/versions\/([0-9][^/]*)(?:\/[^/]+)?$/.exec(exe);
  return match?.[1] === cli ? match[2] : undefined;
}

export function recogniseCli(exePath: string): string | null {
  const trimmed = exePath.trim(), base = path.basename(trimmed).toLowerCase();
  if (!base) return null;
  if (KNOWN_CLIS.has(base)) return base;
  const norm = trimmed.replaceAll("\\", "/").toLowerCase();
  if (/\/claude\/versions\/[^/]+$/.test(norm)) return "claude";
  return /\/\.grok\/downloads\/(?:agent-host|grok)-[^/]+$/.test(norm) ? "grok" : null;
}

// Share the native process readers between parent lookup and discovery. Only
// discovery requests a directory, after filtering on owner and executable.
function loadLibProc() {
  const { dlopen, FFIType: t } = require("bun:ffi") as typeof import("bun:ffi");
  return dlopen("libproc.dylib", {
    proc_listallpids: { args: [t.ptr, t.i32], returns: t.i32 },
    proc_pidpath: { args: [t.i32, t.ptr, t.u32], returns: t.i32 },
    proc_pidinfo: { args: [t.i32, t.i32, t.u64, t.ptr, t.i32], returns: t.i32 },
  }).symbols;
}
let lib: ReturnType<typeof loadLibProc> | undefined;
const darwin = () => lib ??= loadLibProc();
const ptr = (buf: ArrayBufferView) => (require("bun:ffi") as typeof import("bun:ffi")).ptr(buf);

export function processIds() {
  if (process.platform === "linux") return fs.readdirSync("/proc").filter((s) => /^\d+$/.test(s)).map(Number);
  const pids = new Int32Array(8192), n = darwin().proc_listallpids(ptr(pids), pids.byteLength);
  return n < 0 ? null : pids.subarray(0, n);
}

export function processDirectory(pid: number) {
  if (process.platform === "linux") return attempt(() => fs.readlinkSync(`/proc/${pid}/cwd`)) ?? "";
  const buf = Buffer.alloc(2352);
  if (darwin().proc_pidinfo(pid, 9, 0n, ptr(buf), buf.length) <= 0) return "";
  return buf.toString("utf8", 152, 1176).split("\0", 1)[0];
}

let bootCache: number | undefined;
export const linuxBootTime = () => bootCache ??= Number(attempt(() => fs.readFileSync("/proc/stat", "utf8").match(/^btime (\d+)/m)?.[1])) || 0;

export function linuxStartedAt(stat: string, btimeSec: number, mtimeMs = 0): string | undefined {
  const end = stat.lastIndexOf(")");
  const ticks = end < 0 ? NaN : Number(stat.slice(end + 2).trim().split(/\s+/)[19]);
  if (btimeSec > 0 && Number.isFinite(ticks) && ticks >= 0) return new Date((btimeSec + ticks / 100) * 1000).toISOString();
  return mtimeMs > 0 ? new Date(mtimeMs).toISOString() : undefined;
}

export function getProcessInfo(pid: number, uid?: number): ProcInfo | null {
  if (!Number.isFinite(pid) || pid <= 0) return null;
  try {
    if (process.platform === "linux") {
      const dir = `/proc/${pid}`;
      if (uid !== undefined && fs.statSync(dir).uid !== uid) return null;
      const stat = fs.readFileSync(dir + "/stat", "utf8"), end = stat.lastIndexOf(")");
      if (end < 0) return null;
      const ppid = Number(stat.slice(end + 2).split(" ")[1]) || 0;
      const exe = attempt(() => fs.readlinkSync(dir + "/exe")) || "";
      const startedAt = linuxStartedAt(stat, linuxBootTime()) || attempt(() => fs.statSync(dir).mtime.toISOString());
      return { pid, ppid, startedAt, exe };
    }
    const bsd = Buffer.alloc(136);
    if (darwin().proc_pidinfo(pid, 3, 0n, ptr(bsd), bsd.length) !== bsd.length || (uid !== undefined && bsd.readUInt32LE(20) !== uid)) return null;
    const start = Number(bsd.readBigUInt64LE(120)), startedAt = start > 0 ? new Date(start * 1000).toISOString() : undefined;
    const buf = Buffer.allocUnsafe(4096), len = darwin().proc_pidpath(pid, ptr(buf), buf.length);
    return { pid, ppid: bsd.readUInt32LE(16), startedAt, exe: len > 0 ? buf.toString("utf8", 0, len) : "" };
  } catch { return null; }
}

export function getParentChain(startPid = process.ppid, maxDepth = 64, lookup: (pid: number) => ProcInfo | null = getProcessInfo): ProcInfo[] {
  const chain: ProcInfo[] = [], seen = new Set<number>();
  let pid = startPid;
  for (let depth = 0; depth < maxDepth && pid > 1 && !seen.has(pid); depth++) {
    seen.add(pid);
    const info = lookup(pid);
    if (!info) { chain.push({ pid, ppid: 0, exe: "" }); break; }
    chain.push(info); pid = info.ppid;
  }
  return chain;
}

export function findNearestCliParent(startPid = process.ppid): {
  pid: number; startedAt?: string; cli?: string; pids: number[];
} {
  const chain = getParentChain(startPid);
  const at = chain.findIndex((p) => recogniseCli(p.exe));
  const bounded = at < 0 ? chain : chain.slice(0, at + 1);
  const pids = bounded.map(({ pid }) => pid);
  const parent = at < 0 ? undefined : chain[at];
  return { pid: parent?.pid ?? startPid, startedAt: (parent ?? chain[0])?.startedAt, cli: parent ? recogniseCli(parent.exe)! : undefined, pids: pids.length ? pids : [startPid] };
}

export const isPidAlive = (pid: number) => attempt(() => process.kill(pid, 0)) ?? false;
