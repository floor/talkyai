import { showHook } from "../delivery/client.ts";
import * as fs from "node:fs";
import { getPaths } from "../shared/config.ts";

type HookParse = { event: string; cli: string; hold: boolean; listen: boolean; skip: number };

const parseHook = (argv: string[]): HookParse => argv.reduce<HookParse>((s, a, i, all) => s.skip === i ? s : a === "--hold" ? { ...s, hold: true } : a === "--listen" ? { ...s, listen: true } : a === "--cli" ? { ...s, cli: all[i + 1] || s.cli, skip: i + 1 } : a.startsWith("--cli=") ? { ...s, cli: a.slice(6) } : a === "--bun" ? { ...s, skip: i + 1 } : a.startsWith("--bun=") ? s : a.startsWith("-") || s.event ? s : { ...s, event: a }, { event: "", cli: "auto", hold: false, listen: false, skip: -1 });

const sessionHook = (p: HookParse, quiet = false) => ((joined: { seat?: string; quiet?: boolean }) => import("./join.ts").then((m) => m.runJoin(["--hook", "--cli", p.cli], joined)).then((code) => code === 0 && p.listen && joined.seat ? import("./wait.ts").then((m) => m.runWait(["--hook", "listener", "--mode", "listener", "--as", joined.seat, "--async-rewake", "--timeout", "3600"])) : code))({ quiet });

const postHook = async (p: HookParse): Promise<number> => {
  const sock = getPaths().sock;
  if (!fs.existsSync(sock)) return 0;
  const identity = { pid: String(process.ppid), cli: p.cli };
  try {
    const res = await fetch(`http://localhost/v0/hook?${new URLSearchParams({ ...identity, event: p.event })}`, {
      method: "POST", unix: sock, headers: { Connection: "close" }, signal: AbortSignal.timeout(1000),
    });
    if (res.status === 200) {
      const text = await res.text();
      if (text) await showHook(text, res.headers, identity);
      return 0;
    }
    if (res.status !== 204) return 0;
    const hold = p.hold || process.env.TALKY_HOLD === "1" || res.headers.get("talky-hold") === "1";
    if (hold && /^(Stop|AfterAgent|post_agent)$/.test(p.event)) {
      const m = await import("./wait.ts");
      return m.runWait(["--hook", p.event, "--cli", p.cli, "--timeout", process.env.TALKY_HOLD_TIMEOUT || "25"]);
    }
    return 0;
  } catch {
    return 0;
  }
};

export const runHook = async (argv: string[]): Promise<number> => process.env.TALKY_OFF === "1" ? 0 : ((p: HookParse) => !/^[A-Za-z0-9_]+$/.test(p.event) || !/^[a-zA-Z0-9._-]+$/.test(p.cli) ? 0 : p.event === "SessionStart" || p.event === "session_start" ? sessionHook(p) : p.event === "sessionStart" ? sessionHook(p, true).then((code) => code || postHook(p)) : p.listen ? import("./wait.ts").then((m) => m.runWait(["--hook", "listener", "--mode", "listener", "--async-rewake", "--timeout", "3600"])) : postHook(p))(parseHook(argv));
