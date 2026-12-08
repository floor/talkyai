import { hubFetch } from "../delivery/client.ts";
import { formatMessageLine } from "../delivery/config.ts";
import type { Message } from "../delivery/types.ts";

export async function runShow(argv: string[]): Promise<number> {
  let seat = "";
  let cli = "claude";
  let event = "PostToolUse";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--seat" && i + 1 < argv.length) seat = argv[++i];
    else if (a.startsWith("--seat=")) seat = a.slice("--seat=".length);
    else if (a === "--cli" && i + 1 < argv.length) cli = argv[++i];
    else if (a.startsWith("--cli=")) cli = a.slice("--cli=".length);
    else if (a === "--event" && i + 1 < argv.length) event = argv[++i];
    else if (a.startsWith("--event=")) event = a.slice("--event=".length);
  }

  if (!seat) return 0;

  let messages: Message[] = [];
  try {
    const res = await hubFetch<{ messages: Message[] }>(
      `/unread?seat=${encodeURIComponent(seat)}&peek=1`,
    );
    messages = res.messages;
  } catch {
    return 0;
  }

  if (messages.length === 0) return 0;

  const lines = messages.map((m) => formatMessageLine(m)).join("\n");
  let payload: unknown;
  if (event === "Stop") {
    payload = { decision: "block", reason: lines };
  } else if (event === "AfterAgent") {
    payload = { decision: "deny", reason: lines };
  } else {
    payload = {
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext: lines,
      },
    };
  }

  // Write and flush stdout before marking read
  await new Promise<void>((resolve) => {
    process.stdout.write(JSON.stringify(payload) + "\n", () => resolve());
  });

  try {
    await hubFetch("/ack", {
      method: "POST",
      body: JSON.stringify({
        seat,
        messageIds: messages.map((m) => m.messageId),
      }),
    });
  } catch {
    // ignore ack errors in hook
  }

  return 0;
}
