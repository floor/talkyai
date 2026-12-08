import { extractAsFlag, hubFetch, resolveSeat } from "../delivery/client.ts";
import { formatMessageLine } from "../delivery/config.ts";
import type { Message } from "../delivery/types.ts";

export async function runWait(argv: string[]): Promise<number> {
  const { asSeat, rest } = extractAsFlag(argv);
  let timeout = 30;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--timeout" && i + 1 < rest.length) {
      timeout = Number(rest[++i]);
    } else if (rest[i].startsWith("--timeout=")) {
      timeout = Number(rest[i].slice("--timeout=".length));
    }
  }
  if (!Number.isFinite(timeout) || timeout <= 0) timeout = 30;

  const seat = await resolveSeat(asSeat);
  const res = await hubFetch<{ messages: Message[] }>(
    `/wait?seat=${encodeURIComponent(seat)}&timeout=${encodeURIComponent(String(timeout))}`,
  );

  if (res.messages.length === 0) {
    return 1;
  }

  const lines = res.messages.map((m) => formatMessageLine(m)).join("\n") + "\n";
  await new Promise<void>((resolve) => {
    process.stdout.write(lines, () => resolve());
  });

  await hubFetch("/ack", {
    method: "POST",
    body: JSON.stringify({
      seat,
      messageIds: res.messages.map((m) => m.messageId),
    }),
  });
  return 0;
}
