// Contract tests for talky v0 (spec/README.md).
// One test per rule of spec/ (rule id at the start of each title), exercised over the /v0 HTTP API
// against a hub started on a temp socket ($TALKYAI_HOME in $TMPDIR).
// Expectations come from the RFC, not from src/. A failing test is a finding.

import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TalkyHub } from "../src/delivery/hub.ts";

let home: string;
let sock: string;
let hub: TalkyHub;
let n = 0;
const DEAD_PID = 4194303; // no such process: presence must read offline

function uuidv7(): string {
  const ms = BigInt(Date.now());
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[0] = Number((ms >> 40n) & 0xffn);
  b[1] = Number((ms >> 32n) & 0xffn);
  b[2] = Number((ms >> 24n) & 0xffn);
  b[3] = Number((ms >> 16n) & 0xffn);
  b[4] = Number((ms >> 8n) & 0xffn);
  b[5] = Number(ms & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function seat(prefix = "s"): string {
  n += 1;
  return `${prefix}${n}@ct`;
}

async function api(
  method: string,
  p: string,
  opts: { seat?: string; epoch?: number; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  const u = new URL(`http://localhost${p}`);
  if (opts.seat) u.searchParams.set("seat", opts.seat);
  if (opts.epoch !== undefined) u.searchParams.set("epoch", String(opts.epoch));
  const res = await fetch(u, {
    method,
    unix: sock,
    headers: { "Content-Type": "application/json" },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

async function joinRaw(s: string, extra: Record<string, unknown> = {}) {
  return api("POST", "/v0/join", {
    body: {
      seat: s,
      cli: "claude",
      cliVersion: "2.1.348",
      machine: "test",
      pid: process.pid,
      cwd: home,
      joinedAt: new Date().toISOString(),
      ...extra,
    },
  });
}

async function joinSeat(s: string, extra: Record<string, unknown> = {}) {
  const r = await joinRaw(s, extra);
  if (r.status !== 200) throw new Error(`join ${s} failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

async function sendAs(
  from: string,
  epoch: number,
  to: string,
  text: string,
  extra: Record<string, unknown> = {},
) {
  return api("POST", "/v0/send", {
    body: { seat: from, epoch, from, to, kind: "message", text, messageId: uuidv7(), replyTo: null, ...extra },
  });
}

async function hookPresence(s: string, state: string): Promise<void> {
  // set presence the way a real hook line does: one POST /v0/hook (no file)
  const event = state === "idle" ? "Stop" : state === "blocked" ? "Notification" : "UserPromptSubmit";
  await api("POST", `/v0/hook?seat=${s}&cli=auto&pid=${process.pid}&event=${event}`);
}

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 2000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await Bun.sleep(50);
  }
  return false;
}

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-contract-"));
  process.env.TALKYAI_HOME = home;
  sock = path.join(home, "hub.sock");
  hub = new TalkyHub();
  await hub.start();
});

afterAll(() => {
  hub.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

// --- Section 1: addresses and groups ---

test("ADDR-1: the hub refuses addresses outside ^[a-z]([a-z0-9-]{0,30}[a-z0-9])?$ with no --", async () => {
  const bad = ["UPPER@ct", "1a@ct", "a@ct-", "a--b@ct", `${"a".repeat(33)}@ct`, "a@CT", "a@"];
  for (const b of bad) {
    const r = await joinRaw(b);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("bad_request");
  }
  const ok = await joinRaw(`ok-${n}@ct`);
  expect(ok.status).toBe(200);
});

test("ADDR-4, REG-4, REG-14: the last join wins for the process only — new epoch, memberships and waiting messages kept", async () => {
  const s = seat("rj");
  const j1 = await joinSeat(s);
  expect(j1.epoch).toBe(1);
  await api("POST", "/v0/groups/join", { body: { seat: s, epoch: j1.epoch, group: "@extra" } });
  const j2 = await joinSeat(s);
  expect(j2.epoch).toBe(2);
  expect(j2.row.groups).toContain("@extra");
  expect(j2.row.groups).toContain("@ct");
  const stale = await api("GET", "/v0/unread", { seat: s, epoch: 1 });
  expect(stale.status).toBe(409);
  expect(stale.body.error.code).toBe("stale_epoch");
  const cur = await api("GET", "/v0/unread", { seat: s, epoch: 2 });
  expect(cur.status).toBe(200);
});

test("ADDR-5: a message to @group reaches every member except the sender, offline included", async () => {
  const a = seat("ga");
  const b = seat("gb");
  const ja = await joinSeat(a);
  await joinSeat(b, { pid: DEAD_PID });
  const r = await sendAs(a, ja.epoch, "@ct", "to group");
  expect(r.status).toBe(200);
  const recips = r.body.recipients;
  expect(recips.some((x: any) => x.seat === a)).toBe(false);
  const bEntry = recips.find((x: any) => x.seat === b);
  expect(bEntry).toBeTruthy();
  expect(bEntry.receipt).toBe("sent"); // offline: stored, not delivered
});

test("ADDR-5: a group send with no other member is accepted and has no recipient", async () => {
  const s = `solo${++n}@eg`;
  const j = await joinSeat(s);
  const r = await sendAs(s, j.epoch, "@eg", "hello");
  expect(r.status).toBe(200);
  expect(r.body.recipients).toEqual([]);
});

test("ADDR-6: writing to a group needs a membership (403); writing to a seat address is open", async () => {
  const out = `out${++n}@og`;
  const target = seat("tw");
  const jo = await joinSeat(out);
  await joinSeat(target);
  const toGroup = await sendAs(out, jo.epoch, "@ct", "hi");
  expect(toGroup.status).toBe(403);
  expect(toGroup.body.error.code).toBe("not_member");
  const toSeat = await sendAs(out, jo.epoch, target, "hi");
  expect(toSeat.status).toBe(200);
});

test("ADDR-6: setting a group's topic needs a membership in it", async () => {
  const out = `out${++n}@og`;
  const jo = await joinSeat(out);
  const r = await api("POST", "/v0/topic", { body: { seat: out, epoch: jo.epoch, group: "@ct", topic: "x" } });
  expect(r.status).toBe(403);
  expect(r.body.error.code).toBe("not_member");
});

test("ADDR-7: one topic per group, last write wins, shown at join and by who", async () => {
  const m = seat("tp");
  const jm = await joinSeat(m);
  await api("POST", "/v0/topic", { body: { seat: m, epoch: jm.epoch, group: "@ct", topic: "one" } });
  await api("POST", "/v0/topic", { body: { seat: m, epoch: jm.epoch, group: "@ct", topic: "two" } });
  const fresh = seat("tp2");
  const jf = await joinSeat(fresh);
  expect(jf.topic).toBe("two");
  const who = await api("GET", "/v0/who?group=@ct", { seat: fresh, epoch: jf.epoch });
  expect(JSON.stringify(who.body)).toContain("two");
});

test("ADDR-8: leave with no group removes the row and only that; a send to a row-less address is refused", async () => {
  const s = seat("lv");
  const j = await joinSeat(s);
  const lv = await api("POST", "/v0/leave", { body: { seat: s, epoch: j.epoch } });
  expect(lv.status).toBe(200);
  const sender = seat("lv2");
  const js = await joinSeat(sender);
  const r = await sendAs(sender, js.epoch, s, "anyone?");
  expect(r.status).toBe(404);
  expect(r.body.error.code).toBe("unknown_address");
  const who = await api("GET", "/v0/who", { seat: s });
  expect(who.body.seats.find((x: any) => x.seat === s)).toBeUndefined();
});

test("ADDR-8: a left seat's receipts stay as they were", async () => {
  const off = seat("of");
  const jo = await joinSeat(off, { pid: DEAD_PID });
  const sender = seat("of2");
  const js = await joinSeat(sender);
  const sent = await sendAs(sender, js.epoch, off, "stored");
  const id = sent.body.messageId;
  await api("POST", "/v0/leave", { body: { seat: off, epoch: jo.epoch } });
  const rec = await api("GET", `/v0/receipts/${id}`);
  const entry = (rec.body.receipts || []).find((x: any) => x.seat === off);
  expect(entry).toBeTruthy();
  expect(entry.sentAt).toBeTruthy();
});

test("ADDR-9: no seat can join the group system", async () => {
  const s = seat("sys");
  const j = await joinSeat(s);
  const r = await api("POST", "/v0/groups/join", { body: { seat: s, epoch: j.epoch, group: "@system" } });
  expect([400, 403]).toContain(r.status);
});

// --- Section 2: the message ---

test("MSG-1: messageId is a UUIDv7 made by the sender; the hub refuses another form", async () => {
  const a = seat("id");
  const b = seat("id2");
  const ja = await joinSeat(a);
  await joinSeat(b);
  const v4 = crypto.randomUUID(); // valid UUID, wrong version
  const r = await sendAs(a, ja.epoch, b, "hi", { messageId: v4 });
  expect(r.status).toBe(400);
  expect(r.body.error.code).toBe("bad_request");
});

test("MSG-1: a second send of the same id with the same body returns the stored message — no new seq, no push", async () => {
  const a = seat("dd");
  const b = seat("dd2");
  const ja = await joinSeat(a);
  await joinSeat(b);
  const id = uuidv7();
  const r1 = await sendAs(a, ja.epoch, b, "hi", { messageId: id });
  expect(r1.status).toBe(200);
  const r2 = await sendAs(a, ja.epoch, b, "hi", { messageId: id });
  expect(r2.status).toBe(200);
  expect(r2.body.seq).toBe(r1.body.seq);
  const hist = await api("GET", "/v0/history", { seat: b, epoch: 1 });
  expect(hist.body.messages.filter((m: any) => m.messageId === id).length).toBe(1);
});

test("MSG-1: the same id with any difference is refused (409 id_conflict)", async () => {
  const a = seat("cf");
  const b = seat("cf2");
  const ja = await joinSeat(a);
  await joinSeat(b);
  const id = uuidv7();
  await sendAs(a, ja.epoch, b, "hi", { messageId: id });
  const r = await sendAs(a, ja.epoch, b, "bye", { messageId: id });
  expect(r.status).toBe(409);
  expect(r.body.error.code).toBe("id_conflict");
});

test("MSG-2: seq is strictly increasing and order is seq alone", async () => {
  const a = seat("sq");
  const b = seat("sq2");
  const ja = await joinSeat(a);
  const jb = await joinSeat(b);
  const seqs: number[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await sendAs(a, ja.epoch, b, `m${i}`);
    seqs.push(r.body.seq);
  }
  expect(seqs[0] < seqs[1] && seqs[1] < seqs[2]).toBe(true);
  const un = await api("GET", "/v0/unread", { seat: b, epoch: jb.epoch });
  const useqs = un.body.messages.map((m: any) => m.seq);
  expect(useqs).toEqual([...useqs].sort((x, y) => x - y));
});

test("MSG-3: contextId is set by the hub — own id when replyTo is null, the parent's when replying", async () => {
  const a = seat("cx");
  const b = seat("cx2");
  const ja = await joinSeat(a);
  const jb = await joinSeat(b);
  const m1 = await sendAs(a, ja.epoch, b, "one");
  expect(m1.body.message.contextId).toBe(m1.body.messageId);
  const m2 = await sendAs(a, ja.epoch, b, "two", { replyTo: m1.body.messageId });
  expect(m2.body.message.contextId).toBe(m1.body.message.contextId);
  const hist = await api("GET", "/v0/history", { seat: b, epoch: jb.epoch });
  expect(hist.body.messages.find((m: any) => m.messageId === m2.body.messageId).contextId).toBe(m1.body.message.contextId);
});

test("MSG-9: replyTo must be a stored message — an unknown id is refused", async () => {
  const a = seat("rp");
  const b = seat("rp2");
  const ja = await joinSeat(a);
  await joinSeat(b);
  const r = await sendAs(a, ja.epoch, b, "re", { replyTo: uuidv7() });
  expect(r.status).toBe(404);
  expect(r.body.error.code).toBe("unknown_message");
});

test("MSG-14: the hub refuses a reply to a notice (409 notice_no_reply)", async () => {
  const a = seat("nt");
  const b = seat("nt2");
  const ja = await joinSeat(a);
  await joinSeat(b);
  const notice = await sendAs(a, ja.epoch, b, "fyi", { kind: "notice" });
  expect(notice.status).toBe(200);
  expect(notice.body.message.kind).toBe("notice");
  const r = await sendAs(a, ja.epoch, b, "re: fyi", { replyTo: notice.body.messageId });
  expect(r.status).toBe(409);
  expect(r.body.error.code).toBe("notice_no_reply");
});

test("MSG-7: text is at most 65,536 bytes — larger is refused 413 too_large", async () => {
  const a = seat("tl");
  const b = seat("tl2");
  const ja = await joinSeat(a);
  await joinSeat(b);
  const ok = await sendAs(a, ja.epoch, b, "x".repeat(65536));
  expect(ok.status).toBe(200);
  const big = await sendAs(a, ja.epoch, b, "x".repeat(65537));
  expect(big.status).toBe(413);
  expect(big.body.error.code).toBe("too_large");
});

test("MSG-11: the whole message, unknown fields included, is at most 131,072 bytes", async () => {
  const a = seat("wl");
  const b = seat("wl2");
  const ja = await joinSeat(a);
  await joinSeat(b);
  const r = await sendAs(a, ja.epoch, b, "small", { padding: "y".repeat(131072) });
  expect(r.status).toBe(413);
  expect(r.body.error.code).toBe("too_large");
});

test("MSG-8: sentAt is the hub's clock, RFC 3339 UTC with milliseconds", async () => {
  const a = seat("ts");
  const b = seat("ts2");
  const ja = await joinSeat(a);
  await joinSeat(b);
  const r = await sendAs(a, ja.epoch, b, "time");
  expect(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(r.body.sentAt)).toBe(true);
});

test("MSG-11: unknown fields are kept and passed on", async () => {
  const a = seat("uk");
  const b = seat("uk2");
  const ja = await joinSeat(a);
  const jb = await joinSeat(b);
  const r = await sendAs(a, ja.epoch, b, "hi", { xCustom: "keepme" });
  expect(r.body.message.xCustom).toBe("keepme");
  const hist = await api("GET", "/v0/history", { seat: b, epoch: jb.epoch });
  expect(hist.body.messages.find((m: any) => m.messageId === r.body.messageId).xCustom).toBe("keepme");
});

// --- Section 3: receipts ---

test("RCPT-2: sent is set for every recipient when the hub accepts", async () => {
  const a = seat("r1");
  const b = seat("r1b");
  const ja = await joinSeat(a);
  await joinSeat(b);
  const r = await sendAs(a, ja.epoch, b, "rcpt");
  const rec = await api("GET", `/v0/receipts/${r.body.messageId}`);
  const entry = rec.body.receipts.find((x: any) => x.seat === b);
  expect(entry.sentAt).toBeTruthy();
});

test("RCPT-3: delivered when the machine holds a copy and the row is not offline; for an offline seat, at join", async () => {
  const a = seat("d1");
  const off = seat("d1o");
  const ja = await joinSeat(a);
  const jo = await joinSeat(off, { pid: DEAD_PID });
  const r = await sendAs(a, ja.epoch, off, "wait");
  let rec = await api("GET", `/v0/receipts/${r.body.messageId}`);
  expect(rec.body.receipts.find((x: any) => x.seat === off).deliveredAt).toBeNull();
  await joinSeat(off, { pid: process.pid }); // the seat comes online
  rec = await api("GET", `/v0/receipts/${r.body.messageId}`);
  expect(rec.body.receipts.find((x: any) => x.seat === off).deliveredAt).toBeTruthy();
  expect(jo.epoch).toBe(1);
});

test("RCPT-4: notified is kept as first, last and count when a wake path reports success", async () => {
  const a = seat("n1");
  const w = seat("n1w");
  const ja = await joinSeat(a);
  const jw = await joinSeat(w);
  const waitP = api("GET", "/v0/wait", { seat: w, epoch: jw.epoch });
  // give the wait a moment to register, then send
  await Bun.sleep(100);
  const r = await sendAs(a, ja.epoch, w, "wake me");
  expect(r.body.recipients[0].push).toBe("notified");
  const waitR = await waitP;
  expect(waitR.status).toBe(200);
  expect(waitR.body.messages.length).toBe(1);
  const rec = await api("GET", `/v0/receipts/${r.body.messageId}`);
  const entry = rec.body.receipts.find((x: any) => x.seat === w);
  expect(entry.notifiedCount >= 1).toBe(true);
  expect(entry.notifiedAt).toBeTruthy();
  expect(entry.notifiedLastAt).toBeTruthy();
});

test("RCPT-5, RCPT-6: a notification never marks read; read only after the seat's side fetched and wrote out", async () => {
  const a = seat("rd");
  const b = seat("rd2");
  const ja = await joinSeat(a);
  const jb = await joinSeat(b);
  await hookPresence(b, "idle");
  const r = await sendAs(a, ja.epoch, b, "read me");
  expect(r.body.recipients[0].push).toBe("none"); // idle without an open wait: no wake fired (RFC section 8 push table)
  let rec = await api("GET", `/v0/receipts/${r.body.messageId}`);
  expect(rec.body.receipts.find((x: any) => x.seat === b).readAt).toBeNull();
  const un = await api("GET", "/v0/unread", { seat: b, epoch: jb.epoch });
  expect(un.body.messages.length).toBe(1); // unread marks nothing
  rec = await api("GET", `/v0/receipts/${r.body.messageId}`);
  expect(rec.body.receipts.find((x: any) => x.seat === b).readAt).toBeNull();
  const rd = await api("POST", "/v0/receipt", {
    body: { seat: b, epoch: jb.epoch, messageIds: [r.body.messageId], event: "read", at: new Date().toISOString() },
  });
  expect(rd.status).toBe(200);
  rec = await api("GET", `/v0/receipts/${r.body.messageId}`);
  const entry = rec.body.receipts.find((x: any) => x.seat === b);
  expect(entry.readAt).toBeTruthy();
  expect(entry.deliveredAt <= entry.readAt).toBe(true); // read implies delivered
});

test("RCPT-9, RCPT-10: a record only moves forward — an earlier read instant is stored as the step before it", async () => {
  const a = seat("fw");
  const b = seat("fw2");
  const ja = await joinSeat(a);
  const jb = await joinSeat(b);
  const r = await sendAs(a, ja.epoch, b, "order");
  const rec1 = await api("GET", `/v0/receipts/${r.body.messageId}`);
  const entry1 = rec1.body.receipts.find((x: any) => x.seat === b);
  const early = new Date(Date.parse(entry1.sentAt) - 1000).toISOString();
  await api("POST", "/v0/receipt", {
    body: { seat: b, epoch: jb.epoch, messageIds: [r.body.messageId], event: "read", at: early },
  });
  const rec2 = await api("GET", `/v0/receipts/${r.body.messageId}`);
  const entry2 = rec2.body.receipts.find((x: any) => x.seat === b);
  expect(entry2.readAt >= entry2.deliveredAt).toBe(true);
  expect(entry2.readAt >= entry2.sentAt).toBe(true);
});

// --- Section 4: presence ---

test("HTTP-15: the presence record posted by the seat's machine is what who shows", async () => {
  const s = seat("pr");
  const j = await joinSeat(s);
  const r = await api("POST", "/v0/presence", {
    body: { seat: s, epoch: j.epoch, state: "working", since: new Date().toISOString(), source: "hook", n: 1 },
  });
  expect(r.status).toBe(200);
  const who = await api("GET", "/v0/who", { seat: s, epoch: j.epoch });
  expect(who.body.seats.find((x: any) => x.seat === s).state).toBe("working");
});

test("PRES-12: changes are ordered — a lower n never replaces a higher one", async () => {
  const s = seat("pn");
  const j = await joinSeat(s);
  await api("POST", "/v0/presence", {
    body: { seat: s, epoch: j.epoch, state: "working", since: new Date().toISOString(), source: "hook", n: 2 },
  });
  await api("POST", "/v0/presence", {
    body: { seat: s, epoch: j.epoch, state: "idle", since: new Date().toISOString(), source: "hook", n: 1 },
  });
  const who = await api("GET", "/v0/who", { seat: s, epoch: j.epoch });
  expect(who.body.seats.find((x: any) => x.seat === s).state).toBe("working");
});

test("PRES-11: only the hub says offline — a presence post cannot override it", async () => {
  const s = seat("ol");
  const j = await joinSeat(s, { pid: DEAD_PID });
  await api("POST", "/v0/presence", {
    body: { seat: s, epoch: j.epoch, state: "idle", since: new Date().toISOString(), source: "hook", n: 1 },
  });
  const who = await api("GET", "/v0/who", { seat: s, epoch: j.epoch });
  expect(who.body.seats.find((x: any) => x.seat === s).state).toBe("offline");
});

test("PRES-13, HTTP-16: away is set by talky away, shown to senders, cleared by the seat's next send", async () => {
  const s = seat("aw");
  const j = await joinSeat(s);
  await api("POST", "/v0/away", { body: { seat: s, epoch: j.epoch, reason: "brb" } });
  let who = await api("GET", "/v0/who", { seat: s, epoch: j.epoch });
  expect(who.body.seats.find((x: any) => x.seat === s).away).toBe("brb");
  const other = seat("aw2");
  const jo = await joinSeat(other);
  const r = await sendAs(other, jo.epoch, s, "ping");
  expect(r.body.recipients[0].away).toBe("brb"); // shown to the sender
  await sendAs(s, j.epoch, other, "back");
  who = await api("GET", "/v0/who", { seat: s, epoch: j.epoch });
  expect(who.body.seats.find((x: any) => x.seat === s).away).toBeNull();
});

// --- Section 5: the registry ---

test("REG-1, REG-15: one row per seat; an offline row is kept until leave, with its waiting messages", async () => {
  const off = seat("k1");
  const j = await joinSeat(off, { pid: DEAD_PID });
  const who = await api("GET", "/v0/who", { seat: off, epoch: j.epoch });
  const row = who.body.seats.find((x: any) => x.seat === off);
  expect(row).toBeTruthy();
  expect(row.state).toBe("offline");
  expect(row.epoch).toBe(1);
  expect(Array.isArray(row.groups)).toBe(true);
});

test("REG-10, HTTP-10: while a wait is open the row's wake is its mode; none when closed", async () => {
  const s = seat("wk");
  const j = await joinSeat(s);
  const waitP = api("GET", "/v0/wait?timeout=1&mode=listener", { seat: s, epoch: j.epoch });
  await Bun.sleep(100);
  const who1 = await api("GET", "/v0/who", { seat: s, epoch: j.epoch });
  expect(who1.body.seats.find((x: any) => x.seat === s).wake).toBe("listener");
  const waitR = await waitP;
  expect(waitR.status).toBe(204);
  const who2 = await api("GET", "/v0/who", { seat: s, epoch: j.epoch });
  expect(who2.body.seats.find((x: any) => x.seat === s).wake).toBe("none");
});

// --- Section 6: the wake contract ---

test("HTTP-18: push per presence — working in-turn, blocked held, idle/unknown without a wait none, open wait notified, offline none, notice none", async () => {
  const a = seat("p1");
  const ja = await joinSeat(a);
  const mk = async (state: string | null, dead = false) => {
    const s = seat("p1x");
    const j = await joinSeat(s, dead ? { pid: DEAD_PID } : {});
    if (state) await hookPresence(s, state);
    return { s, j };
  };
  const working = await mk("working");
  const blocked = await mk("blocked");
  const idle = await mk("idle");
  const unknownS = await mk(null);
  const offline = await mk(null, true);
  const cases: Array<[any, string]> = [
    [working, "in-turn"],
    [blocked, "held"],
    [idle, "none"], // no open wait: no wake fired, so "none" (RFC section 8 push table)
    [unknownS, "none"], // same for unknown
    [offline, "none"],
  ];
  for (const [c, push] of cases) {
    const r = await sendAs(a, ja.epoch, c.s, "push");
    expect(r.body.recipients[0].push).toBe(push);
  }
  // an idle seat with an open GET /v0/wait is woken: push "notified"
  const waitIdle = await mk("idle");
  const waitP = api("GET", "/v0/wait?timeout=3", { seat: waitIdle.s, epoch: waitIdle.j.epoch });
  await Bun.sleep(100);
  const rW = await sendAs(a, ja.epoch, waitIdle.s, "wake");
  expect(rW.body.recipients[0].push).toBe("notified");
  const waitR = await waitP;
  expect(waitR.status).toBe(200);
  expect(waitR.body.messages.some((m: any) => m.text === "wake")).toBe(true);
  const notice = await sendAs(a, ja.epoch, idle.s, "notice", { kind: "notice" });
  expect(notice.body.recipients[0].push).toBe("none");
});

test("WAKE-4: one notification per seat covers all its unread messages", async () => {
  const a = seat("w1");
  const w = seat("w1w");
  const ja = await joinSeat(a);
  const jw = await joinSeat(w);
  await sendAs(a, ja.epoch, w, "first");
  await sendAs(a, ja.epoch, w, "second");
  const waitR = await api("GET", "/v0/wait?timeout=3", { seat: w, epoch: jw.epoch });
  expect(waitR.status).toBe(200);
  expect(waitR.body.messages.length).toBe(2); // one wake returned both
  // wait marks nothing: both still unread
  const un = await api("GET", "/v0/unread", { seat: w, epoch: jw.epoch });
  expect(un.body.messages.length).toBe(2);
});

test("MSG-15, WAKE-8: a notice wakes nobody — an open wait times out 204 on a notice, then wakes on a message", async () => {
  const a = seat("w2");
  const w = seat("w2w");
  const ja = await joinSeat(a);
  const jw = await joinSeat(w);
  const waitP = api("GET", `/v0/wait?timeout=1&mode=listener`, { seat: w, epoch: jw.epoch });
  await Bun.sleep(100);
  await sendAs(a, ja.epoch, w, "fyi", { kind: "notice" });
  const waitR = await waitP;
  expect(waitR.status).toBe(204);
  const waitP2 = api("GET", "/v0/wait?timeout=3", { seat: w, epoch: jw.epoch });
  await Bun.sleep(100);
  await sendAs(a, ja.epoch, w, "real");
  const waitR2 = await waitP2;
  expect(waitR2.status).toBe(200);
  expect(waitR2.body.messages.some((m: any) => m.text === "real")).toBe(true);
});

test("HTTP-10: wait long-polls and returns 204 at the timeout, marking nothing", async () => {
  const s = seat("w3");
  const j = await joinSeat(s);
  const r = await api("GET", `/v0/wait?timeout=1`, { seat: s, epoch: j.epoch });
  expect(r.status).toBe(204);
  const un = await api("GET", "/v0/unread", { seat: s, epoch: j.epoch });
  expect(un.body.messages).toEqual([]);
});

// --- Section 7: anti-loop rules ---

test("RATE-1, RATE-5, RATE-6, RATE-7: the rate limit refuses with retryAfter and does not queue — 20 in 60 s accepted, the 21st refused", async () => {
  const a = seat("rl");
  const b = seat("rl2");
  const ja = await joinSeat(a);
  await joinSeat(b);
  for (let i = 0; i < 20; i++) {
    const r = await sendAs(a, ja.epoch, b, `m${i}`);
    expect(r.status).toBe(200);
  }
  const r21 = await sendAs(a, ja.epoch, b, "over");
  expect(r21.status).toBe(429);
  expect(r21.body.error.code).toBe("rate_limited");
  expect(r21.body.retryAfter).toBeGreaterThan(0);
  // a refused send created nothing
  const hist = await api("GET", "/v0/history", { seat: b, epoch: 1 });
  expect(hist.body.messages.some((m: any) => m.text === "over")).toBe(false);
});

test("RATE-2: a group send counts once toward the sender's limit", async () => {
  const a = seat("rg");
  const b1 = seat("rg1");
  const b2 = seat("rg2");
  const ja = await joinSeat(a);
  await joinSeat(b1);
  await joinSeat(b2);
  for (let i = 0; i < 19; i++) {
    const r = await sendAs(a, ja.epoch, b1, `d${i}`);
    expect(r.status).toBe(200);
  }
  const g = await sendAs(a, ja.epoch, "@ct", "group once");
  expect(g.status).toBe(200); // 20th send, counted once although several recipients
  const over = await sendAs(a, ja.epoch, b1, "over");
  expect(over.status).toBe(429);
});

// --- Section 8: the hub's API ---

test("HTTP-4: GET /v0/health answers protocol 0 and the hub's time", async () => {
  const r = await api("GET", "/v0/health");
  expect(r.status).toBe(200);
  expect(r.body.protocol).toBe(0);
  expect(/^\d{4}-\d{2}-\d{2}T/.test(r.body.time)).toBe(true);
});

test("HTTP-20: a hub asked for a version it does not serve answers 426 protocol", async () => {
  const r = await api("GET", "/v1/health");
  expect(r.status).toBe(426);
  expect(r.body.error.code).toBe("protocol");
});

test("HTTP-3, REG-14: every call made as a seat carries seat and epoch — a stale or missing epoch is refused", async () => {
  const s = seat("ep");
  await joinSeat(s);
  const r = await api("POST", "/v0/send", {
    body: { seat: s, from: s, to: seat("ep2"), kind: "message", text: "x", messageId: uuidv7(), replyTo: null },
  });
  expect(r.status).toBe(409);
  expect(r.body.error.code).toBe("stale_epoch");
});

test("HTTP-12: history by seq, with after, with, and limit bounds", async () => {
  const a = seat("h1");
  const b = seat("h2");
  const ja = await joinSeat(a);
  const jb = await joinSeat(b);
  const seqs: number[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await sendAs(a, ja.epoch, b, `h${i}`);
    seqs.push(r.body.seq);
  }
  const all = await api("GET", "/v0/history", { seat: b, epoch: jb.epoch });
  expect(all.body.messages.length).toBe(3);
  const after = await api("GET", `/v0/history?after=${seqs[0]}`, { seat: b, epoch: jb.epoch });
  expect(after.body.messages.map((m: any) => m.seq)).toEqual([seqs[1], seqs[2]]);
  const withA = await api("GET", `/v0/history?with=${a}`, { seat: b, epoch: jb.epoch });
  expect(withA.body.messages.length).toBe(3);
  const withOther = await api("GET", `/v0/history?with=${seat("h9")}`, { seat: b, epoch: jb.epoch });
  expect(withOther.body.messages.length).toBe(0);
  const limited = await api("GET", `/v0/history?limit=2`, { seat: b, epoch: jb.epoch });
  expect(limited.body.messages.length).toBe(2);
});

test("RCPT-6, HTTP-12: history marks nothing — a seat that only ran history stays unread", async () => {
  const a = seat("hm");
  const b = seat("hm2");
  const ja = await joinSeat(a);
  const jb = await joinSeat(b);
  const r = await sendAs(a, ja.epoch, b, "hist");
  await api("GET", "/v0/history", { seat: b, epoch: jb.epoch });
  const rec = await api("GET", `/v0/receipts/${r.body.messageId}`);
  expect(rec.body.receipts.find((x: any) => x.seat === b).readAt).toBeNull();
});

// --- Section 8, the wait row: long waits must survive past the server's idle cut ---

test("HTTP-10: GET /v0/wait?timeout=12 answers 204 at about 12 s, not a reset at 10 s", async () => {
  const s = seat("lw");
  const j = await joinSeat(s);
  const t0 = Date.now();
  const r = await api("GET", "/v0/wait?timeout=12", { seat: s, epoch: j.epoch });
  const dt = Date.now() - t0;
  expect(r.status).toBe(204);
  expect(dt).toBeGreaterThanOrEqual(11000);
  expect(dt).toBeLessThan(15000);
}, 30000);

test("HTTP-10: a message sent 13 s into an open wait is returned by that same wait, within 2 s of the send", async () => {
  const a = seat("lwm");
  const w = seat("lww");
  const ja = await joinSeat(a);
  const jw = await joinSeat(w);
  const waitP = api("GET", "/v0/wait?timeout=20", { seat: w, epoch: jw.epoch });
  await Bun.sleep(13000); // past the 10 s idle cut: on faulty code the first wait is reset and fetch retries
  const t0 = Date.now();
  const r = await sendAs(a, ja.epoch, w, "late");
  expect(r.status).toBe(200);
  const waitR = await waitP;
  const dt = Date.now() - t0;
  expect(waitR.status).toBe(200);
  expect(waitR.body.messages.some((m: any) => m.text === "late")).toBe(true);
  expect(dt).toBeLessThan(2000);
}, 40000);

// --- Revision 2: hooks reach the hub over its socket ---

test("HTTP-23, HTTP-3: POST /v0/hook takes seat/cli/event as query params, no epoch, no body; sets presence and hooksSeen; answers the unread text with Talky-Through; marks nothing", async () => {
  const a = seat("hk");
  const w = seat("hkw");
  const ja = await joinSeat(a);
  const jw = await joinSeat(w);
  const sent = await sendAs(a, ja.epoch, w, "hook text");
  const seq = sent.body.seq;
  const r = await api("POST", `/v0/hook?seat=${w}&cli=auto&pid=${process.pid}&event=UserPromptSubmit`);
  expect(r.status).toBe(200);
  expect(r.headers.get("Talky-Through")).toBe(String(seq));
  expect(JSON.stringify(r.body)).toContain("hook text");
  const who = await api("GET", "/v0/who", { seat: w, epoch: jw.epoch });
  const row = who.body.seats.find((x: any) => x.seat === w);
  expect(row.state).toBe("working");
  expect(row.hooksSeen).toContain("UserPromptSubmit");
  const rec = await api("GET", `/v0/receipts/${sent.body.messageId}`);
  expect(rec.body.receipts.find((x: any) => x.seat === w).readAt).toBeNull(); // the hook marks nothing
});

test("HTTP-23: text given to one hook is not given to another for 10 s; a seat with no row gets 204", async () => {
  const a = seat("hk2");
  const w = seat("hk2w");
  const ja = await joinSeat(a);
  await joinSeat(w);
  await sendAs(a, ja.epoch, w, "once only");
  const r1 = await api("POST", `/v0/hook?seat=${w}&cli=auto&pid=${process.pid}&event=PostToolUse`);
  expect(r1.status).toBe(200);
  const r2 = await api("POST", `/v0/hook?seat=${w}&cli=auto&pid=${process.pid}&event=PostToolUse`);
  expect(r2.status).toBe(204);
  const ghost = await api("POST", `/v0/hook?seat=ghost${++n}@ct&cli=auto&pid=${process.pid}&event=Stop`);
  expect(ghost.status).toBe(204);
});

test("HTTP-24: hook/shown confirms the exact through and epoch handoff", async () => {
  const a = seat("hs");
  const w = seat("hsw");
  const ja = await joinSeat(a);
  const jw = await joinSeat(w);
  const sent = await sendAs(a, ja.epoch, w, "shown");
  const seq = sent.body.seq;
  const r = await api("POST", `/v0/hook?seat=${w}&cli=auto&pid=${process.pid}&event=Stop`);
  expect(r.status).toBe(200);
  expect(r.headers.get("Talky-Through")).toBe(String(seq));
  const epoch = r.headers.get("Talky-Epoch");
  expect(epoch).toBe(String(jw.epoch));
  const offer = r.headers.get("Talky-Offer");
  expect(offer).toBeTruthy();
  const sh = await api("POST", `/v0/hook/shown?seat=${w}&pid=${process.pid}&through=${seq}&epoch=${epoch}&offer=${offer}`);
  expect(sh.status).toBe(204);
  const rec = await api("GET", `/v0/receipts/${sent.body.messageId}`);
  expect(rec.body.receipts.find((x: any) => x.seat === w).readAt).toBeTruthy();
  const un = await api("GET", "/v0/unread", { seat: w, epoch: jw.epoch });
  expect(un.body.messages.length).toBe(0);
});

test("WAKE-12: the hub answers a hook request within 1 s, so a hook line can give up after 1 s", async () => {
  const s = seat("wk12");
  await joinSeat(s);
  const t0 = Date.now();
  const r = await api("POST", `/v0/hook?seat=${s}&cli=auto&pid=${process.pid}&event=Stop`);
  const dt = Date.now() - t0;
  expect(r.status).toBe(204);
  expect(dt).toBeLessThan(1000);
});

test("REG-13: a hook reaches the hub in one request over its socket and writes no file between hook and hub", async () => {
  const s = seat("rg13");
  const j = await joinSeat(s);
  const r = await api("POST", `/v0/hook?seat=${s}&cli=auto&pid=${process.pid}&event=UserPromptSubmit`);
  expect(r.status).toBe(204);
  const who = await api("GET", "/v0/who", { seat: s, epoch: j.epoch });
  expect(who.body.seats.find((x: any) => x.seat === s).state).toBe("working");
  expect(fs.existsSync(path.join(home, "presence", `${s}.json`))).toBe(false);
});

test("PRES-14: presence is kept in memory — after a hub restart an alive seat is unknown until its next hook event", async () => {
  const s = seat("p14");
  const j = await joinSeat(s);
  await api("POST", `/v0/hook?seat=${s}&cli=auto&pid=${process.pid}&event=UserPromptSubmit`);
  let who = await api("GET", "/v0/who", { seat: s, epoch: j.epoch });
  expect(who.body.seats.find((x: any) => x.seat === s).state).toBe("working");
  hub.stop();
  hub = new TalkyHub();
  await hub.start();
  who = await api("GET", "/v0/who", { seat: s, epoch: j.epoch });
  expect(who.body.seats.find((x: any) => x.seat === s).state).toBe("unknown");
  await api("POST", `/v0/hook?seat=${s}&cli=auto&pid=${process.pid}&event=PostToolUse`);
  who = await api("GET", "/v0/who", { seat: s, epoch: j.epoch });
  expect(who.body.seats.find((x: any) => x.seat === s).state).toBe("working");
});

// --- Section 2 durability (last: restarts the hub) ---

test("MSG-12: nothing is lost at a restart — seq never repeats, messages persist; after restart an alive pid is unknown, a dead pid is offline (revision 3)", async () => {
  const a = seat("rs");
  const b = seat("rs2");
  const d = seat("rsd");
  const ended = seat("rse");
  const ja = await joinSeat(a);
  const jb = await joinSeat(b);
  await joinSeat(d, { pid: DEAD_PID });
  await joinSeat(ended);
  expect((await api("POST", `/v0/hook?seat=${ended}&cli=auto&pid=${process.pid}&event=SessionEnd`)).status).toBe(204);
  const r1 = await sendAs(a, ja.epoch, b, "before restart");
  expect(r1.status).toBe(200);
  const seq1 = r1.body.seq;

  hub.stop();
  hub = new TalkyHub();
  await hub.start();

  const h = await api("GET", "/v0/health");
  expect(h.body.protocol).toBe(0);
  const hist = await api("GET", "/v0/history", { seat: b, epoch: jb.epoch });
  expect(hist.body.messages.some((m: any) => m.messageId === r1.body.messageId)).toBe(true);
  const r2 = await sendAs(a, ja.epoch, b, "after restart");
  expect(r2.status).toBe(200);
  expect(r2.body.seq).toBeGreaterThan(seq1);
  const who = await api("GET", "/v0/who");
  const rows = who.body.seats;
  // spec revision 3: on the hub's own machine, alive pid -> unknown until next hook event, dead pid -> offline
  expect(rows.find((x: any) => x.seat === b).state).toBe("unknown");
  expect(rows.find((x: any) => x.seat === d).state).toBe("offline");
  expect(rows.find((x: any) => x.seat === ended).state).toBe("offline");
  const held = await sendAs(a, ja.epoch, ended, "until rejoin");
  expect(held.body.recipients[0].receipt).toBe("sent");
  let rec = await api("GET", `/v0/receipts/${held.body.messageId}`);
  expect(rec.body.receipts.find((x: any) => x.seat === ended).deliveredAt).toBeNull();
  await joinSeat(ended);
  rec = await api("GET", `/v0/receipts/${held.body.messageId}`);
  expect(rec.body.receipts.find((x: any) => x.seat === ended).deliveredAt).toBeTruthy();
});
