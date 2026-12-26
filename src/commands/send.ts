import { fail, hubFetch, hubPost, resolveSeatAuth } from "../delivery/client.ts";
import { uuidv7 } from "../shared/config.ts";
import type { MessageKind, ReceiptRecord, SendRecipientResult } from "../shared/types.ts";

export async function runSend(argv: string[]): Promise<number> {
  let asSeat: string | undefined;
  let replyTo: string | null = null;
  let kind: MessageKind = "message";
  let waitMs = 0;
  const positional: string[] = []; let textMode = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!textMode && a === "--") textMode = true;
    else if (!textMode && positional.length < 2 && a === "--as") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return fail("Missing value for --as");
      asSeat = value; i++;
    } else if (!textMode && positional.length < 2 && a.startsWith("--as=")) {
      asSeat = a.slice(5);
      if (!asSeat) return fail("Missing value for --as");
    } else if (!textMode && positional.length < 2 && a === "--reply-to" && i + 1 < argv.length) replyTo = argv[++i];
    else if (!textMode && positional.length < 2 && a === "--notice") kind = "notice";
    else if (!textMode && positional.length < 2 && a === "--wait") {
      const next = argv[i + 1];
      if (next !== undefined && /^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(next)) {
        waitMs = Number(argv[++i]) * 1000;
        if (waitMs < 0) return fail(`Invalid --wait value: ${next}`);
      } else waitMs = 30_000;
    } else if (!textMode && positional.length < 2 && a.startsWith("--wait=")) {
      const value = a.slice(7), seconds = Number(value);
      if (!value || !Number.isFinite(seconds) || seconds < 0) return fail(`Invalid --wait value: ${value}`);
      waitMs = seconds * 1000;
    } else if (!textMode && positional.length < 2 && a.startsWith("-")) return fail(`Unknown flag: ${a}`);
    else positional.push(a);
  }

  const to = positional[0];
  const text = positional.slice(1).join(" ");
  if (!to || !text) return fail("Usage: talky send [--as <seat>] [--notice] [--reply-to <id>] [--wait[=<seconds>]] <to> <text>");

  const { seat, epoch } = await resolveSeatAuth(asSeat);
  const messageId = uuidv7();
  const res = await hubPost<{ messageId: string; recipients: SendRecipientResult[] }>(
    "/v0/send", { seat, epoch, messageId, to, kind, text, replyTo },
  );

  console.log(res.messageId);
  for (const r of res.recipients) {
    const awayPart = r.away ? `  away=${JSON.stringify(r.away)}` : "";
    console.log(
      `${r.seat}  ${r.state} since ${r.since} (${r.source})${awayPart}  ${r.receipt}; ${r.push}`,
    );
  }
  if (waitMs) {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      const state = await hubFetch<{ receipts: ReceiptRecord[]; waitingFor?: string[]; refused?: { peerId: string; code: string }[]; unresolvedPeers?: string[] }>(`/v0/receipts/${res.messageId}`);
      if (state.refused?.length || state.unresolvedPeers?.length) {
        for (const { peerId, code } of state.refused || []) console.error(`${res.messageId} refused by ${peerId} (${code})`);
        for (const peer of state.unresolvedPeers || []) console.error(`${res.messageId} unresolved on ${peer}`);
        return 1;
      }
      if (!(state.waitingFor?.length) && state.receipts.every((r) => r.readAt)) return 0;
      await Bun.sleep(200);
    }
    console.error(`timed out waiting for ${res.messageId}`);
    return 1;
  }
  return 0;
}
