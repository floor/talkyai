import { extractAsFlag, fail, getSeatEpoch, hubFetch, hubPost, options, postReadReceipt, resolveSeatAuth, writeOutput } from "../delivery/client.ts";
import { formatHookPayload, formatMessageLine } from "../shared/config.ts";
import type { Message, Presence, ReceiptRecord, State, WakeMode } from "../shared/types.ts";

export async function runAway(argv: string[], clear = false): Promise<number> {
  const { asSeat, rest } = extractAsFlag(argv), { seat, epoch } = await resolveSeatAuth(asSeat);
  const reason = clear ? null : rest.join(" ") || "away";
  await hubPost("/v0/away", { seat, epoch, reason });
  console.log(clear ? `${seat}  back` : `${seat}  away=${JSON.stringify(reason)}`);
  return 0;
}

export async function runTopic(argv: string[]): Promise<number> {
  const { asSeat, rest } = extractAsFlag(argv), group = rest[0], topic = rest.slice(1).join(" ");
  if (!group || !topic) return fail("Usage: talky topic <@group> <topic>");
  const { seat, epoch } = await resolveSeatAuth(asSeat);
  await hubPost("/v0/topic", { seat, epoch, group, topic });
  console.log(`${group}  topic=${topic}`);
  return 0;
}

export async function runLeave(argv: string[]): Promise<number> {
  const { asSeat, rest } = extractAsFlag(argv), group = rest.find((a) => !a.startsWith("-"));
  const { seat, epoch } = await resolveSeatAuth(asSeat);
  await hubPost(group ? "/v0/groups/leave" : "/v0/leave", { seat, epoch, group });
  console.log(group ? `${seat}  left ${group}` : `${seat}  left hub`);
  return 0;
}

async function showUnread(seat: string, epoch: number, format: (messages: Message[]) => string) {
  const { messages } = await hubFetch<{ messages: Message[] }>(`/v0/unread?seat=${encodeURIComponent(seat)}&epoch=${epoch}`);
  if (!messages.length) return;
  await writeOutput(format(messages));
  await postReadReceipt(seat, epoch, messages);
}

export async function runUnread(argv: string[]): Promise<number> {
  const { seat, epoch } = await resolveSeatAuth(extractAsFlag(argv).asSeat);
  await showUnread(seat, epoch, (msgs) => msgs.map(formatMessageLine).join("\n") + "\n");
  return 0;
}

export async function runReceipts(argv: string[]): Promise<number> {
  const id = argv.find((a) => !a.startsWith("-"));
  if (!id) return fail("Usage: talky receipts <messageId>");
  const res = await hubFetch<{ receipts: ReceiptRecord[]; waitingFor?: string[]; refused?: { peerId: string; code: string }[]; unresolvedPeers?: string[] }>(`/v0/receipts/${encodeURIComponent(id)}`);
  for (const r of res.receipts) {
    const parts = [`sent=${r.sentAt}`, r.hubId && `hub=${r.hubId}`, r.deliveredAt && `delivered=${r.deliveredAt}`,
      r.notifiedAt && `notified=${r.notifiedAt}(x${r.notifiedCount ?? 1})`, r.readAt && `read=${r.readAt}`];
    console.log(`${r.seat}  ${parts.filter(Boolean).join("  ")}`);
  }
  for (const hub of res.waitingFor || []) console.log(`waiting for ${hub}`);
  for (const item of res.refused || []) console.log(`${item.peerId}  refused ${item.code}`);
  for (const peer of res.unresolvedPeers || []) console.log(`${peer}  unresolved`);
  return 0;
}

export async function runHistory(argv: string[]): Promise<number> {
  const { asSeat, rest } = extractAsFlag(argv);
  const { values, rest: args } = options(rest, [], ["--with", "--after", "--limit"]);
  const withAddr = values["--with"] || args.find((a) => !a.startsWith("-"));
  const after = Number(values["--after"]), limit = Number(values["--limit"]) || 100;
  const { seat, epoch } = await resolveSeatAuth(asSeat);
  const qs = new URLSearchParams({ seat, epoch: String(epoch), limit: String(limit) });
  if (withAddr) qs.set("with", withAddr);
  if (args.includes("--since-read")) qs.set("sinceRead", "1"); else if (after > 0) qs.set("after", String(after));
  const { messages } = await hubFetch<{ messages: Message[] }>(`/v0/history?${qs}`);
  if (messages.length) console.log("# seq is this hub's own");
  messages.forEach((m) => console.log(formatMessageLine(m)));
  return 0;
}

type WhoSeat = { seat: string; reserved?: boolean; cli: string; machine?: string; cwd?: string; state: State; since: string; source: string; wake?: WakeMode; groups?: string[]; away?: string | null; lastState?: State; linkDownSince?: string; unread: number };
type WhoMachine = { machine: string; answered: boolean; link?: unknown; seen: Array<{ cli: string; pid: number; cwd: string; startedAt: string }> };

export async function runWho(argv: string[]): Promise<number> {
  const showAll = argv.includes("--all"), filter = argv.find((a) => !a.startsWith("-"));
  const qs = showAll ? "?all=1" : filter ? `${filter.startsWith("@") ? "?group=" : "?seat="}${encodeURIComponent(filter)}` : "";
  const res = await hubFetch<{ seats: WhoSeat[]; machines?: WhoMachine[] }>(`/v0/who${qs}`);
  for (const s of res.seats) {
    const away = s.away ? `  away=${JSON.stringify(s.away)}` : "", location = s.machine ? `  [${s.machine}:${s.cwd || ""}]` : "";
    const link = s.source === "link" && s.state === "offline" ? `  was=${s.lastState || "unknown"}  linkDownSince=${s.linkDownSince || s.since}` : "";
    const recovery = s.reserved ? `  recover with talky join ${s.seat}` : "";
    console.log(`${s.seat}  ${s.cli}  ${s.state} since ${s.since} (${s.source})  wake=${s.wake || "none"}  groups=[${(s.groups || []).join(",")}]  unread=${s.unread}${away}${link}${location}${recovery}`);
  }
  if (showAll) for (const m of res.machines || []) {
    console.log(`Machine: ${m.machine} (${m.answered ? "answered" : "not answering"})${m.link ? `  link=${JSON.stringify(m.link)}` : ""}`);
    for (const s of m.seen) console.log(`  ${s.cli}  pid=${s.pid}  cwd=${s.cwd}  startedAt=${s.startedAt}  seen, not joined`);
  }
  return 0;
}

export async function runWhoami(argv: string[]): Promise<number> {
  const { asSeat } = extractAsFlag(argv), { seat } = await resolveSeatAuth(asSeat);
  console.log(seat);
  return 0;
}

export async function runPresence(argv: string[]): Promise<number> {
  const flag = argv.find((arg) => arg.startsWith("-")), target = argv[0];
  if (flag) return fail(`Unknown flag: ${flag}`);
  if (target !== undefined && !target) return fail("Seat cannot be empty");
  if (argv.length > 1) return fail("Usage: talky presence [seat]");
  const { seats } = await hubFetch<{ seats: Presence[] }>(`/v0/who${target ? `?seat=${encodeURIComponent(target)}` : ""}`);
  seats.forEach((p) => console.log(`${p.seat}  ${p.state} since ${p.since} (${p.source})`));
  return 0;
}

export async function runShow(argv: string[]): Promise<number> {
  const { values } = options(argv, ["--seat", "--cli", "--event"]);
  const seat = values["--seat"], cli = values["--cli"] ?? "", event = values["--event"] ?? "PostToolUse";
  if (!seat) return 0;
  const epoch = await getSeatEpoch(seat);
  await showUnread(seat, epoch, (msgs) => formatHookPayload(event, msgs, cli)).catch(() => {});
  return 0;
}

export async function runHub(_argv: string[]): Promise<number> {
  const { TalkyHub } = await import("../delivery/hub.ts"), hub = new TalkyHub();
  try { await hub.start(); }
  catch (e) {
    if (e instanceof Error && e.message.startsWith("Hub already running")) return hub.stop(), 0;
    throw e;
  }
  const stop = () => { hub.stop(); process.exit(0); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  await new Promise(() => {});
  return 0;
}
