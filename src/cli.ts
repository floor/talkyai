#!/usr/bin/env bun
import * as fs from "node:fs";
import * as path from "node:path";

type Runner = (argv: string[]) => Promise<number>;
const loaders: Record<string, () => Promise<Runner>> = {
  hub: () => import("./commands/basic.ts").then((m) => m.runHub),
  join: () => import("./commands/join.ts").then((m) => m.runJoin),
  hook: () => import("./commands/hook.ts").then((m) => m.runHook),
  leave: () => import("./commands/basic.ts").then((m) => m.runLeave),
  send: () => import("./commands/send.ts").then((m) => m.runSend),
  unread: () => import("./commands/basic.ts").then((m) => m.runUnread),
  wait: () => import("./commands/wait.ts").then((m) => m.runWait),
  history: () => import("./commands/basic.ts").then((m) => m.runHistory),
  who: () => import("./commands/basic.ts").then((m) => m.runWho),
  whoami: () => import("./commands/basic.ts").then((m) => m.runWhoami),
  receipts: () => import("./commands/basic.ts").then((m) => m.runReceipts),
  away: () => import("./commands/basic.ts").then((m) => (args) => m.runAway(args, false)),
  back: () => import("./commands/basic.ts").then((m) => (args) => m.runAway(args, true)),
  topic: () => import("./commands/basic.ts").then((m) => m.runTopic),
  show: () => import("./commands/basic.ts").then((m) => m.runShow),
  presence: () => import("./commands/basic.ts").then((m) => m.runPresence),
  scan: () => import("./commands/scan.ts").then((m) => m.runScan),
  install: () => import("./commands/install.ts").then((m) => m.runInstall),
  uninstall: () => import("./commands/install.ts").then((m) => m.runUninstall),
  peer: () => import("./commands/peer.ts").then((m) => m.runPeer),
  link: () => import("./commands/link.ts").then((m) => m.runLink),
  unlink: () => import("./commands/link.ts").then((m) => m.runUnlink),
  links: () => import("./commands/link.ts").then((m) => m.runLinks),
  detect: () => import("./commands/detect.ts").then((m) => m.runDetect),
};

async function main(): Promise<number> {
  const [verb, ...args] = process.argv.slice(2);
  if (!verb || verb === "-h" || verb === "--help") {
    console.log("Usage: talky <hub|join|hook|leave|send|unread|wait|history|who|whoami|receipts|away|back|topic|show|scan|install|uninstall|peer|link|unlink|links|presence|detect> [args]");
    return verb ? 0 : 1;
  }
  if (verb === "-v" || verb === "--version") {
    const version = (JSON.parse(fs.readFileSync(path.join(import.meta.dir, "../package.json"), "utf8")) as { version: string }).version;
    console.log(`talky ${version}`);
    return 0;
  }
  const load = loaders[verb];
  if (load) return (await load())(args);
  console.error(`Unknown verb: ${verb}`);
  return 1;
}

try { process.exit(await main()); }
catch (err) { console.error(err instanceof Error ? err.message : String(err)); process.exit(1); }
