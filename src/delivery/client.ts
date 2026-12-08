import { getPaths } from "./config.ts";
import { getPresenceApi } from "./presence-bridge.ts";

export async function hubFetch<T = unknown>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  const { sock } = getPaths();
  const res = await fetch(`http://localhost${path}`, {
    ...init,
    unix: sock,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Hub HTTP ${res.status}`);
  }
  return data;
}

export function extractAsFlag(argv: string[]): { asSeat?: string; rest: string[] } {
  const rest: string[] = [];
  let asSeat: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--as" && i + 1 < argv.length) {
      asSeat = argv[++i];
    } else if (argv[i].startsWith("--as=")) {
      asSeat = argv[i].slice("--as=".length);
    } else {
      rest.push(argv[i]);
    }
  }
  return { asSeat, rest };
}

export async function resolveSeat(explicitAs?: string): Promise<string> {
  if (explicitAs) return explicitAs;
  if (process.env.TALKY_SEAT) return process.env.TALKY_SEAT;
  if (process.env.TALKING_SEAT) return process.env.TALKING_SEAT;

  const presApi = await getPresenceApi();
  const all = presApi.seats();
  const byPid = all.find((s) => s.pid && s.pid === process.ppid);
  if (byPid) return byPid.seat;

  const cwd = process.cwd();
  const byCwd = all.filter((s) => s.cwd === cwd);
  if (byCwd.length === 1) return byCwd[0].seat;

  throw new Error("No joined seat matched; run 'talky join <name@group>' or pass --as");
}
