import * as fs from "node:fs";
import * as path from "node:path";
import { runHub } from "./commands/hub.ts";
import { runJoin } from "./commands/join.ts";
import { runReceipts } from "./commands/receipts.ts";
import { runSend } from "./commands/send.ts";
import { runShow } from "./commands/show.ts";
import { runUnread } from "./commands/unread.ts";
import { runWait } from "./commands/wait.ts";
import { runWho } from "./commands/who.ts";

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const verb = argv[0];
  const rest = argv.slice(1);

  if (!verb || verb === "-h" || verb === "--help") {
    console.log(
      "Usage: talky <hub|join|send|unread|wait|who|receipts|show|presence> [args]",
    );
    return verb ? 0 : 1;
  }

  switch (verb) {
    case "hub":
      return await runHub(rest);
    case "join":
      return await runJoin(rest);
    case "send":
      return await runSend(rest);
    case "unread":
      return await runUnread(rest);
    case "wait":
      return await runWait(rest);
    case "who":
      return await runWho(rest);
    case "receipts":
      return await runReceipts(rest);
    case "show":
      return await runShow(rest);
    case "presence": {
      const presenceCli = path.resolve(import.meta.dir, "presence/cli.ts");
      if (!fs.existsSync(presenceCli)) {
        console.error("presence command not yet available");
        return 1;
      }
      const mod = (await import(presenceCli)) as {
        run: (argv: string[]) => Promise<number>;
      };
      return await mod.run(rest);
    }
    default:
      console.error(`Unknown verb: ${verb}`);
      return 1;
  }
}

try {
  const code = await main();
  process.exit(code);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
