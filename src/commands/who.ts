import { hubFetch } from "../delivery/client.ts";
import type { State } from "../delivery/types.ts";

export async function runWho(_argv: string[]): Promise<number> {
  const res = await hubFetch<{
    seats: Array<{
      seat: string;
      state: State;
      since: string;
      source: string;
      unread: number;
    }>;
  }>("/who");

  for (const s of res.seats) {
    console.log(
      `${s.seat}  ${s.state} since ${s.since} (${s.source})  unread=${s.unread}`,
    );
  }
  return 0;
}
