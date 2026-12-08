import { extractAsFlag, hubFetch, resolveSeat } from "../delivery/client.ts";
import { formatMessageLine } from "../delivery/config.ts";
import type { Message } from "../delivery/types.ts";

export async function runUnread(argv: string[]): Promise<number> {
  const { asSeat } = extractAsFlag(argv);
  const seat = await resolveSeat(asSeat);
  const res = await hubFetch<{ messages: Message[] }>(
    `/unread?seat=${encodeURIComponent(seat)}`,
  );

  for (const m of res.messages) {
    console.log(formatMessageLine(m));
  }
  return 0;
}
