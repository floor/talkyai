import { hubFetch } from "../delivery/client.ts";
import type { ReceiptRecord } from "../delivery/types.ts";

export async function runReceipts(argv: string[]): Promise<number> {
  const id = argv.find((a) => !a.startsWith("-"));
  if (!id) {
    console.error("Usage: talky receipts <messageId>");
    return 1;
  }

  const res = await hubFetch<{ messageId: string; receipts: ReceiptRecord[] }>(
    `/receipts/${encodeURIComponent(id)}`,
  );

  for (const r of res.receipts) {
    const parts = [`sent=${r.sentAt}`];
    if (r.deliveredAt) parts.push(`delivered=${r.deliveredAt}`);
    if (r.notifiedAt) parts.push(`notified=${r.notifiedAt}`);
    if (r.readAt) parts.push(`read=${r.readAt}`);
    console.log(`${r.seat}  ${parts.join("  ")}`);
  }
  return 0;
}
