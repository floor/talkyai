import { fail, hubFetch, hubPost } from "../delivery/client.ts";
import { ensureHubRunning } from "./peer.ts";

type Link = {
  host: string; peerId?: string; peerName?: string; active?: boolean; connected?: boolean; dial?: boolean;
  since?: string; lastFrameAt?: string; error?: string | null; pendingCount?: number;
};

export async function runLink(argv: string[]) {
  const host = argv[0];
  if (!host || host.startsWith("-")) return fail("Usage: talky link <host|peerId> [--cmd <command>|--cmd-json <json>|-- <command...>]");
  let cmd: string[] | undefined;
  const jsonAt = argv.indexOf("--cmd-json"), cmdAt = argv.indexOf("--cmd"), sep = argv.indexOf("--");
  if (jsonAt >= 0) cmd = JSON.parse(argv[jsonAt + 1] || "[]");
  else if (sep >= 0 || cmdAt >= 0) cmd = argv.slice(1 + (sep >= 0 ? sep : cmdAt));
  if (cmd && (!Array.isArray(cmd) || cmd.some((part) => typeof part !== "string") || !cmd.length)) throw new Error("invalid command");
  await ensureHubRunning();
  const result = await hubPost<Link & { link?: Link }>("/v0/links", { host, cmd: cmd || undefined });
  const link = result.link || result;
  if (link.error || !link.peerId || (link.dial !== false && !link.connected)) throw new Error(`${host}: ${link.error || "unreachable"}`);
  console.log(`${host}  id=${link.peerId}  name=${link.peerName || ""}`);
  return 0;
}

export async function runUnlink(argv: string[]) {
  const host = argv[0];
  if (!host) return fail("Usage: talky unlink <host|peerId>");
  await ensureHubRunning();
  await hubPost("/v0/unlink", { host });
  console.log(`unlinked ${host}`);
  return 0;
}

export async function runLinks(): Promise<number> {
  await ensureHubRunning();
  const res = await hubFetch<{ hubId: string; hubName: string; links: Link[] }>("/v0/links");
  console.log(`Hub: ${res.hubName}  id=${res.hubId}`);
  if (!res.links.length) console.log("No links");
  const age = (at?: string) => at ? `${Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000))}s` : "-";
  for (const link of res.links) {
    const state = link.connected ? "connected" : link.active && link.dial !== false ? "connecting" : link.active ? "disconnected" : "inactive";
    console.log(
      `${link.host}  id=${link.peerId || "-"}  name=${link.peerName || "-"}  state=${state}  since=${link.since || "-"}  last=${age(link.lastFrameAt)}  pending=${link.pendingCount || 0}${link.error ? `  error=${link.error}` : ""}`,
    );
  }
  return 0;
}
