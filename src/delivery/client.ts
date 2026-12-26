import { getPaths } from "../shared/config.ts";
import { findNearestCliParent } from "../shared/proc.ts";
import type { Message, SeatRecord } from "../shared/types.ts";

export async function hubFetch<T = unknown>(urlPath: string, init?: RequestInit): Promise<T> {
  const headers = { "Content-Type": "application/json", ...init?.headers };
  const res = await fetch(`http://localhost${urlPath}`, { ...init, unix: getPaths().sock, headers });
  return hubJson<T>(res, urlPath);
}

export async function hubJson<T>(res: Response, urlPath = ""): Promise<T> {
  if (res.status === 204) return {} as T;
  const data = await res.json() as T & { error?: { code?: string; message?: string } | string };
  const error = data?.error;
  if (!res.ok && res.status === 404 && urlPath.startsWith("/v0/whoami") && error && typeof error === "object" && error.code === "unknown_address")
    error.message = "No live seat found for this session. Run 'talky join <name@group>' in this session.";
  if (!res.ok) throw new Error(error && typeof error === "object"
    ? `${error.code || res.status}: ${error.message || ""}`
    : String(error || `Hub HTTP ${res.status}`));
  return data;
}

export const hubPost = <T = unknown>(route: string, body: unknown) =>
  hubFetch<T>(route, { method: "POST", body: JSON.stringify(body) });

export const fail = (message: string) => {
  console.error(message);
  return 1;
};

// Parse value options left to right. A value can itself look like an option.
export function options(argv: string[], keys: string[], separateOnly: string[] = [], stopAtSeparator = false) {
  const values: Record<string, string> = {}, positions: Record<string, number> = {}, rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i], [key] = arg.split("=", 1);
    if (stopAtSeparator && arg === "--") { rest.push(...argv.slice(i)); break; }
    if ((keys.includes(arg) || separateOnly.includes(arg)) && i + 1 < argv.length) values[arg] = argv[++i];
    else if (arg !== key && keys.includes(key)) values[key] = arg.slice(key.length + 1);
    else { rest.push(arg); continue; }
    positions[key] = i;
  }
  return { values, positions, rest };
}

export function extractAsFlag(argv: string[]): { asSeat?: string; rest: string[] } {
  const { values, rest } = options(argv, ["--as"], [], true);
  return { asSeat: values["--as"], rest };
}

export function writeOutput(text: string, stderr = false): Promise<void> {
  const stream = stderr ? process.stderr : process.stdout;
  return new Promise((resolve, reject) => {
    stream.once("error", reject);
    stream.write(text, error => {
      if (error) return reject(error);
      stream.off("error", reject);
      resolve();
    });
  });
}

export async function showHook(text: string, headers: Headers, identity: Record<string, string>, stderr = false) {
  await writeOutput(text, stderr);
  const through = headers.get("talky-through"), epoch = headers.get("talky-epoch"), offer = headers.get("talky-offer");
  if (!offer || !through || !/^\d+$/.test(through) || !epoch || !/^\d+$/.test(epoch)) return;
  const q = new URLSearchParams({ ...identity, through, epoch, offer });
  await fetch(`http://localhost/v0/hook/shown?${q}`, {
    method: "POST", unix: getPaths().sock, headers: { Connection: "close" }, signal: AbortSignal.timeout(1000),
  }).catch(() => 0);
}

export async function postReadReceipt(seat: string, epoch: number, messages: Pick<Message, "messageId">[]) {
  // 6,000 quoted UUIDs plus the envelope fit below HTTP-3's 256 KiB cap.
  const at = new Date().toISOString();
  for (let n = 0; n < messages.length; n += 6000) {
    const messageIds = messages.slice(n, n + 6000).map(m => m.messageId);
    await hubPost("/v0/receipt", { seat, epoch, messageIds, event: "read", at });
  }
}

export const lookupSeat = (seat: string) =>
  hubFetch<{ seats: SeatRecord[] }>(`/v0/who?seat=${encodeURIComponent(seat)}`).then(({ seats }) => seats[0]);

export const getSeatEpoch = async (seat: string) => {
  const row = await lookupSeat(seat);
  if (!row || !Number.isInteger(row.epoch) || (row.epoch ?? 0) < 1) throw new Error(`unknown_address: Unknown seat: ${seat}`);
  return row.epoch!;
};
export const namedSeat = (explicit?: string) => explicit || undefined;

export async function resolveSeatAuth(explicitAs?: string): Promise<{ seat: string; epoch: number }> {
  if (explicitAs) return { seat: explicitAs, epoch: await getSeatEpoch(explicitAs) };
  const { pids } = findNearestCliParent();
  return hubFetch(`/v0/whoami?pids=${encodeURIComponent(pids.join(","))}`);
}
