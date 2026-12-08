import { extractAsFlag, hubFetch, resolveSeat } from "../delivery/client.ts";
import type { SendRecipientResult } from "../delivery/types.ts";

export async function runSend(argv: string[]): Promise<number> {
  const { asSeat, rest } = extractAsFlag(argv);
  let replyTo: string | null = null;
  let contextId: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--reply-to" && i + 1 < rest.length) {
      replyTo = rest[++i];
    } else if (a === "--context" && i + 1 < rest.length) {
      contextId = rest[++i];
    } else {
      positional.push(a);
    }
  }

  const to = positional[0];
  const text = positional.slice(1).join(" ");
  if (!to || !text) {
    console.error("Usage: talky send [--as <seat>] <to> <text>");
    return 1;
  }

  const from = await resolveSeat(asSeat);
  const res = await hubFetch<{
    messageId: string;
    recipients: SendRecipientResult[];
  }>("/send", {
    method: "POST",
    body: JSON.stringify({ from, to, text, contextId, replyTo }),
  });

  console.log(res.messageId);
  for (const r of res.recipients) {
    console.log(
      `${r.seat}  ${r.state} since ${r.since} (${r.source})  ${r.receipt}; ${r.push}`,
    );
  }
  return 0;
}
