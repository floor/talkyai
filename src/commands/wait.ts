import { extractAsFlag, hubJson, showHook, lookupSeat, namedSeat, options, postReadReceipt, resolveSeatAuth, writeOutput } from "../delivery/client.ts";
import { formatMessageLine, getPaths } from "../shared/config.ts";
import { findNearestCliParent } from "../shared/proc.ts";
import type { Message } from "../shared/types.ts";

export const shouldBlockListener = (cli?: string, requireAsyncRewake = false) =>
  cli === "claude" || (!requireAsyncRewake && (!cli || cli === "unknown"));

async function resolveSeatWithRetry(
  asSeat: string | undefined,
  maxWaitMs: number,
): Promise<{ seat: string; epoch: number }> {
  const deadline = Date.now() + maxWaitMs;
  while (true) {
    try {
      return await resolveSeatAuth(asSeat);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (Date.now() >= deadline || !msg.includes("unknown_address")) throw e;
      await Bun.sleep(150);
    }
  }
}

export async function runWait(argv: string[]): Promise<number> {
  const { asSeat, rest } = extractAsFlag(argv);
  const { values, positions } = options(rest, ["--timeout", "--hook", "--cli"], ["--mode"]);
  const requireAsyncRewake = rest.includes("--async-rewake"), hookEvent = values["--hook"];
  const mode = (positions["--hook"] ?? -1) > (positions["--mode"] ?? -1) ? "hold" : values["--mode"] ?? "listener";
  const seconds = Number(values["--timeout"]), timeout = Number.isFinite(seconds) && seconds > 0 ? seconds : 30;
  const named = namedSeat(asSeat), parentCli = findNearestCliParent(process.ppid).cli;
  const parentWontBlock = mode === "listener" && !named && !!parentCli && !shouldBlockListener(parentCli, requireAsyncRewake);
  const auth = await resolveSeatWithRetry(asSeat, !parentWontBlock && requireAsyncRewake ? 1800 : 0).catch((e) => {
    if (!requireAsyncRewake) throw e;
  });
  if (!auth) return 0;
  const { seat, epoch } = auth;
  if (mode === "listener" && (named || requireAsyncRewake)) {
    const row = await lookupSeat(seat).catch(() => requireAsyncRewake ? undefined : { cli: parentCli });
    if (!shouldBlockListener(row?.cli, requireAsyncRewake)) return 0;
  }

  const sliceCap = Math.max(1, Number(process.env.TALKY_WAIT_SLICE_SEC || "240") || 240);
  const deadline = Date.now() + timeout * 1000;
  const identity = { seat, pid: String(process.ppid), cli: values["--cli"] || "auto" };
  while (true) {
    const left = Math.ceil((deadline - Date.now()) / 1000);
    if (left <= 0) break;
    const slice = mode === "listener" ? Math.min(left, sliceCap) : left, t0 = Date.now();
    const q = new URLSearchParams({
      ...(hookEvent ? { ...identity, hook: hookEvent } : { seat }), epoch: String(epoch), mode, timeout: String(slice),
    });
    const res = await fetch(`http://localhost/v0/wait?${q}`, { unix: getPaths().sock });
    const data = await hubJson<{ output?: string; messages?: Message[] }>(res);
    if (hookEvent && data.output) {
      await showHook(data.output, res.headers, identity, requireAsyncRewake);
      return requireAsyncRewake ? 2 : 0;
    }
    if (!hookEvent && data.messages?.length) {
      await writeOutput(data.messages.map(formatMessageLine).join("\n") + "\n", requireAsyncRewake);
      await postReadReceipt(seat, epoch, data.messages);
      return requireAsyncRewake ? 2 : 0;
    }
    if (mode !== "listener" || Date.now() - t0 < Math.max(500, slice * 500)) break;
  }
  return hookEvent || requireAsyncRewake ? 0 : 1;
}
