import { afterEach, expect, test } from "bun:test";
process.env.TALKY_ALLOW_LINK_CMD = "1";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { uuidv7 } from "../../src/shared/config.ts";
import { TalkyHub } from "../../src/delivery/hub.ts";

const CAP = 262144;
const hubs: TalkyHub[] = [];

function boot(name: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-sec-"));
  const prevHome = process.env.TALKYAI_HOME;
  const prevName = process.env.TALKY_HUB_NAME;
  process.env.TALKYAI_HOME = home;
  process.env.TALKY_HUB_NAME = name;
  const hub = new TalkyHub();
  return hub.start().finally(() => {
    if (prevHome === undefined) delete process.env.TALKYAI_HOME;
    else process.env.TALKYAI_HOME = prevHome;
    if (prevName === undefined) delete process.env.TALKY_HUB_NAME;
    else process.env.TALKY_HUB_NAME = prevName;
  }).then(() => {
    hubs.push(hub);
    return { hub, home, sock: path.join(home, "hub.sock") };
  });
}

afterEach(() => {
  while (hubs.length) hubs.pop()!.stop();
});

async function api(sock: string, method: string, p: string, body?: unknown) {
  const res = await fetch(`http://localhost${p}`, {
    method,
    unix: sock,
    headers: body === undefined || typeof body === "string" ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed, text };
}

async function until<T>(fn: () => Promise<T | false | null | undefined>, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last as T;
    await Bun.sleep(20);
  }
  throw new Error("timeout " + JSON.stringify(last));
}

function readFrames(res: Response, into: any[]) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  void (async () => {
    while (true) {
      let done = false, value: Uint8Array | undefined;
      try { ({ done, value } = await reader.read()); } catch { break; }
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) into.push(JSON.parse(line));
      }
    }
  })();
}

async function open(sock: string) {
  const conn = crypto.randomUUID();
  const res = await fetch(`http://localhost/v0/peer/stream?conn=${conn}`, { unix: sock });
  const frames: any[] = [];
  readFrames(res, frames);
  expect(frames).toEqual([]);
  return { conn, frames };
}

function peers(a: { hub: TalkyHub }) {
  return (a.hub as any).peers;
}

function msg(fromHubId: string, n: number, text: string, extra: Record<string, unknown> = {}) {
  const id = uuidv7();
  return { v: 0, type: "message", n, fromHubId, message: { messageId: id, contextId: id, kind: "message", from: "pat@far", to: "ann@lab", text, sentAt: new Date().toISOString(), replyTo: null, ...extra } };
}

test("oversized frame bodies are 413 and oversized dial lines close the peer", async () => {
  const a = await boot("alpha");
  const enc = new TextEncoder();
  const header = await fetch(`http://localhost/v0/peer/frame?conn=${crypto.randomUUID()}`, { method: "POST", unix: a.sock, body: "x".repeat(CAP + 1) });
  expect(header.status).toBe(413);
  expect((await header.json()).error.code).toBe("too_large");
  const opened = await open(a.sock);
  const exact = await fetch(`http://localhost/v0/peer/frame?conn=${opened.conn}`, { method: "POST", unix: a.sock, body: "y".repeat(CAP) });
  expect(exact.status).toBe(204);
  const streamed = await (a.hub as any).peerFrame({
    headers: { get: () => null },
    body: new ReadableStream({ start(ctrl) { ctrl.enqueue(new Uint8Array(200000)); ctrl.enqueue(new Uint8Array(70000)); ctrl.close(); } }),
  }, opened.conn);
  expect(streamed.status).toBe(413);
  expect(peers(a).st.conns.has(opened.conn)).toBe(false);

  const live = await open(a.sock);
  const peer = crypto.randomUUID();
  expect((await api(a.sock, "POST", `/v0/peer/frame?conn=${live.conn}`, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: peer, hubName: "far" })).status).toBe(204);
  const c = peers(a).st.conns.get(live.conn);
  peers(a).readProc(c, new ReadableStream({ start(ctrl) { ctrl.enqueue(enc.encode(JSON.stringify({ v: 0, type: "ping" }) + "\n")); } }));
  await until(async () => live.frames.some((f) => f.type === "pong") || null);
  expect(c.closed).toBe(false);

  const fat = await open(a.sock);
  const fatConn = peers(a).st.conns.get(fat.conn);
  peers(a).readProc(fatConn, new ReadableStream({ start(ctrl) { ctrl.enqueue(enc.encode("z".repeat(CAP + 1) + "\n")); ctrl.close(); } }));
  await until(async () => fatConn.closed || null);
  expect(peers(a).st.conns.has(fat.conn)).toBe(false);

  const split = await open(a.sock);
  const splitConn = peers(a).st.conns.get(split.conn);
  peers(a).readProc(splitConn, new ReadableStream({ start(ctrl) { ctrl.enqueue(enc.encode("m".repeat(200000))); ctrl.enqueue(enc.encode("m".repeat(CAP - 200000 + 1))); ctrl.close(); } }));
  await until(async () => splitConn.closed || null);
  expect(peers(a).st.conns.has(split.conn)).toBe(false);

  const edge = await open(a.sock);
  const edgeConn = peers(a).st.conns.get(edge.conn);
  peers(a).readProc(edgeConn, new ReadableStream({ start(ctrl) { ctrl.enqueue(enc.encode("q".repeat(CAP) + "\n")); } }));
  await until(async () => edgeConn.closed || null);
  expect(edgeConn.closed).toBe(true);
}, 15000);

test("held frames stay inside a 64-wide window and drain in a loop", async () => {
  const a = await boot("alpha");
  const joined = await api(a.sock, "POST", "/v0/join", { seat: "ann@lab", cli: "bun-test", cwd: "/tmp", pid: process.pid, machine: "test", joinedAt: new Date().toISOString() });
  expect(joined.status).toBe(200);
  const pipe = await open(a.sock);
  const peer = crypto.randomUUID();
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: peer, hubName: "far" });
  await api(a.sock,"POST",`/v0/peer/frame?conn=${pipe.conn}`,{v:0,type:"ack",n:0});
  for (let n = 64; n >= 2; n--) await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, msg(peer, n, "m" + n));
  expect(peers(a).st.holds.get(peer)?.size).toBe(63);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, msg(peer, 1, "first"));
  await until(async () => pipe.frames.some((f) => f.type === "ack" && f.n === 64) || null);
  const unread = await api(a.sock, "GET", `/v0/unread?seat=ann@lab&epoch=${joined.body.epoch}`);
  expect(unread.body.messages?.length).toBe(64);
  expect(peers(a).st.conns.has(pipe.conn)).toBe(true);

  const gap = await open(a.sock);
  const gapPeer = crypto.randomUUID();
  await api(a.sock, "POST", `/v0/peer/frame?conn=${gap.conn}`, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: gapPeer, hubName: "gap" });
  await api(a.sock,"POST",`/v0/peer/frame?conn=${gap.conn}`,{v:0,type:"ack",n:0});
  await api(a.sock, "POST", `/v0/peer/frame?conn=${gap.conn}`, msg(gapPeer, 2, "held"));
  expect(peers(a).st.holds.get(gapPeer)?.has(2)).toBe(true);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${gap.conn}`, msg(gapPeer, 65, "past-window"));
  expect(peers(a).st.conns.has(gap.conn)).toBe(false);
  expect(peers(a).st.holds.has(gapPeer)).toBe(false);
  expect((await api(a.sock, "POST", `/v0/peer/frame?conn=${gap.conn}`, { v: 0, type: "ping" })).status).toBe(404);

  const full = await open(a.sock);
  const fullPeer = crypto.randomUUID();
  await api(a.sock, "POST", `/v0/peer/frame?conn=${full.conn}`, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: fullPeer, hubName: "full" });
  await api(a.sock,"POST",`/v0/peer/frame?conn=${full.conn}`,{v:0,type:"ack",n:0});
  const bag = new Map<number, any>();
  for (let i = 0; i < 64; i++) bag.set(1000 + i, { v: 0, type: "ping", n: 1000 + i });
  peers(a).st.holds.set(fullPeer, bag);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${full.conn}`, msg(fullPeer, 2, "one-too-many"));
  expect(peers(a).st.conns.has(full.conn)).toBe(false);
  expect(peers(a).st.holds.has(fullPeer)).toBe(false);
}, 20000);

test("inbound rows, topics, messages, recipients, and receipts keep the peer schema", async () => {
  const a = await boot("alpha");
  const joined = await api(a.sock, "POST", "/v0/join", { seat: "ann@lab", cli: "bun-test", cwd: "/tmp", pid: process.pid, machine: "test", joinedAt: new Date().toISOString() });
  expect(joined.status).toBe(200);
  const pipe = await open(a.sock);
  const peer = crypto.randomUUID();
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: peer, hubName: "far" });
  const now = new Date().toISOString();
  const row = { ownerHub: peer, seat: "pat@far", cli: "agent", cwd: "/", joinedAt: now, lastSeen: now, epoch: 1, groups: ["@far"], via: "join", state: "idle", since: now, source: "none", presenceN: 0, wake: "none" };
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "row", row });
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "topic", group: "@lab", topic: "kept", updatedAt: "2099-01-01T00:00:00.000Z", hubId: peer });
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "ack", n: 0 });
  const who = await until(async () => {
    const body = (await api(a.sock, "GET", "/v0/who")).body;
    return body.seats?.some((s: any) => s.seat === "pat@far") ? body : null;
  });
  const copy = who.seats.find((s: any) => s.seat === "pat@far");
  expect(copy.ownerHub).toBe(peer);
  expect(who.topics["@lab"]).toBe("kept");
  const stored = peers(a).db.prep("SELECT hub_id AS hub FROM topics WHERE grp=?").get("@lab") as { hub: string };
  expect(stored.hub).toBe(peer);
  for (const bad of [
    { type: "row", row: { ...row, seat: "x@system", ownerHub: "forged" } },
    { type: "row", row: { ...row, seat: "NotASeat", ownerHub: null } },
    { type: "topic", group: "@system", topic: "nope", updatedAt: now, hubId: peer },
    { type: "topic", group: "@lab", topic: "t".repeat(4097), updatedAt: now, hubId: peer },
  ]) {
    const invalid = await open(a.sock);
    await api(a.sock,"POST",`/v0/peer/frame?conn=${invalid.conn}`,{v:0,type:"hello",protocol:0,numberingEpoch:"0",hubId:crypto.randomUUID(),hubName:"other"});
    await api(a.sock,"POST",`/v0/peer/frame?conn=${invalid.conn}`,{v:0,...bad});
    expect(peers(a).st.conns.has(invalid.conn)).toBe(false);
  }
  const afterSkip = await api(a.sock, "GET", "/v0/who");
  expect(afterSkip.body.seats.some((s: any) => s.seat === "x@system" || s.seat === "NotASeat")).toBe(false);
  expect(afterSkip.body.topics["@lab"]).toBe("kept");
  expect(afterSkip.body.topics["@system"]).toBeUndefined();
  expect(peers(a).st.conns.has(pipe.conn)).toBe(true);

  const badFrom = msg(peer, 1, "nope");
  badFrom.message.from = "nope";
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, badFrom);
  const fat = msg(peer, 2, "hi", { extra: "y".repeat(140000) });
  expect(Buffer.byteLength(JSON.stringify(fat.message))).toBeGreaterThan(131072);
  expect(Buffer.byteLength(JSON.stringify(fat))).toBeLessThanOrEqual(CAP);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, fat);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "recipients", n: 3, messageId: uuidv7(), seats: Array.from({ length: 1001 }, () => "ann@lab") });
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "receipt", n: 4, messageId: uuidv7(), seat: "ann@lab", event: "pwned" });
  const good = msg(peer, 5, "stored");
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, good);
  await until(async () => pipe.frames.some((f) => f.type === "error" && f.n === 1 && f.code === "bad_request") && pipe.frames.some((f) => f.type === "ack" && f.n === 1) || null);
  await until(async () => pipe.frames.some((f) => f.type === "error" && f.n === 2 && f.code === "too_large") && pipe.frames.some((f) => f.type === "ack" && f.n === 2) || null);
  await until(async () => pipe.frames.some((f) => f.type === "error" && f.n === 3 && f.message === "bad seats") && pipe.frames.some((f) => f.type === "ack" && f.n === 4) || null);
  const inbox = await api(a.sock, "GET", `/v0/unread?seat=ann@lab&epoch=${joined.body.epoch}`);
  expect(inbox.body.messages?.some((m: any) => m.messageId === good.message.messageId)).toBe(true);
  expect(inbox.body.messages?.some((m: any) => m.text === "nope" || m.text === "hi")).toBe(false);

  for (let i = 0; i < 1000; i++) peers(a).st.lost.set("pad:" + i, { text: "x" });
  peers(a).lose("ann@lab", peer, false);
  expect(peers(a).st.lost.size).toBe(1000);
  expect((await api(a.sock, "GET", "/v0/who")).body.seats.some((s: any) => s.seat === "ann@lab")).toBe(false);
}, 15000);

test("a second hello closes the stream and names stay within 128 bytes", async () => {
  const a = await boot("alpha");
  const empty = await open(a.sock);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${empty.conn}`, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: crypto.randomUUID(), hubName: "" });
  expect(peers(a).st.conns.has(empty.conn)).toBe(false);
  const links = await until(async () => {
    const body = (await api(a.sock, "GET", "/v0/links")).body;
    return body.links?.some((l: any) => l.error === "bad hello") ? body : null;
  });
  expect(links.links.find((l: any) => l.error === "bad hello").connected).toBe(false);

  const longId = await open(a.sock);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${longId.conn}`, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: "h".repeat(129), hubName: "far" });
  expect(peers(a).st.conns.has(longId.conn)).toBe(false);
  const longName = await open(a.sock);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${longName.conn}`, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: crypto.randomUUID(), hubName: "n".repeat(129) });
  expect(peers(a).st.conns.has(longName.conn)).toBe(false);

  const ok = await open(a.sock);
  const peer = crypto.randomUUID();
  await api(a.sock, "POST", `/v0/peer/frame?conn=${ok.conn}`, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: peer, hubName: "m".repeat(128) });
  await api(a.sock,"POST",`/v0/peer/frame?conn=${ok.conn}`,{v:0,type:"ack",n:0});
  await until(async () => (await api(a.sock, "GET", "/v0/links")).body.links?.some((l: any) => l.peerId === peer && l.connected) || null);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${ok.conn}`, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: crypto.randomUUID(), hubName: "again" });
  expect(peers(a).st.conns.has(ok.conn)).toBe(false);
  expect((await api(a.sock, "POST", `/v0/peer/frame?conn=${ok.conn}`, { v: 0, type: "ping" })).status).toBe(404);
});

test("one scan-ask runs at a time on a connection", async () => {
  const a = await boot("alpha");
  const pipe = await open(a.sock);
  const peer = crypto.randomUUID();
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: peer, hubName: "far" });
  await api(a.sock,"POST",`/v0/peer/frame?conn=${pipe.conn}`,{v:0,type:"ack",n:0});
  let calls = 0;
  let release = () => {};
  peers(a).hooks.scan = () => {
    calls++;
    if (calls === 1) return new Promise((r) => { release = () => r({ answered: true, seen: [] }); });
    return Promise.resolve({ answered: true, seen: [] });
  };
  try {
    await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "scan-ask", id: "a" });
    await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "scan-ask", id: "b" });
    expect(calls).toBe(1);
    expect(peers(a).st.conns.get(pipe.conn).scanning).toBe(true);
    release();
    await until(async () => pipe.frames.some((f) => f.type === "scan-answer" && f.id === "a") || null);
    expect(pipe.frames.some((f) => f.id === "b")).toBe(false);
    await until(async () => peers(a).st.conns.get(pipe.conn).scanning === false ? true : null);
    await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "scan-ask", id: "c" });
    await until(async () => pipe.frames.some((f) => f.type === "scan-answer" && f.id === "c") || null);
    expect(calls).toBe(2);
  } finally { release(); }
});

test("a dash-leading host is 400 and the default ssh argv puts -- before the host", async () => {
  const orig = Bun.spawn;
  const seen: string[][] = [];
  const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  Bun.spawn = ((cmd: string[]) => {
    const hubId = ids[seen.length] || crypto.randomUUID();
    seen.push([...cmd]);
    let dead = false;
    let cancel = () => {};
    let finish = () => {};
    return {
      stdin: { write() {}, flush() {} },
      stdout: new ReadableStream({
        start(ctrl) {
          cancel = () => { dead = true; try { ctrl.close(); } catch { /* already closed */ } };
          setTimeout(() => { if (!dead) ctrl.enqueue(new TextEncoder().encode(JSON.stringify({ v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId, hubName: "box" }) + '\n{"v":0,"type":"ack","n":0}\n' )); }, 0);
        },
      }),
      exited: new Promise<number>((r) => { finish = () => r(0); }),
      kill() { cancel(); finish(); },
    };
  }) as any;
  try {
    const a = await boot("alpha");
    const badHosts = ["-oProxyCommand=curl", "", " bad", "ok\nhost", "a\u0001b", "   "];
    for (const host of badHosts) {
      const res = await api(a.sock, "POST", "/v0/links", { host });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("bad_request");
    }
    for (const cmd of ["ssh", [], [1, "x"]]) {
      const res = await api(a.sock, "POST", "/v0/links", { host: "fine.example", cmd });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe("bad cmd");
    }
    expect(seen.length).toBe(0);
    const bridged = await api(a.sock, "POST", "/v0/links", { host: "box.example", cmd: ["echo", "ok"] });
    expect(bridged.status).toBe(200);
    expect(bridged.body.connected).toBe(true);
    expect(bridged.body.peerId).toBe(ids[0]);
    expect(seen[0]).toEqual(["echo", "ok"]);
    const ssh = await api(a.sock, "POST", "/v0/links", { host: "ssh.example" });
    expect(ssh.status).toBe(200);
    expect(ssh.body.connected).toBe(true);
    expect(seen[1]).toEqual(["ssh", "-o", "BatchMode=yes", "--", "ssh.example", "talky", "peer"]);
  } finally {
    Bun.spawn = orig;
  }
}, 15000);

test("an unknown or closed conn id is 404", async () => {
  const a = await boot("alpha");
  const missing = await api(a.sock, "POST", `/v0/peer/frame?conn=${crypto.randomUUID()}`, { v: 0, type: "ping" });
  expect(missing.status).toBe(404);
  expect(missing.body.error.code).toBe("not_found");
  const pipe = await open(a.sock);
  expect((await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "ping" })).status).toBe(204);
  expect(peers(a).st.conns.has(pipe.conn)).toBe(false);
  const late = await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "ping" });
  expect(late.status).toBe(404);
});

test("hub@system notices, unknown fields, and object groups stay inside the schema", async () => {
  const a = await boot("alpha");
  const joined = await api(a.sock, "POST", "/v0/join", { seat: "ann@lab", cli: "bun-test", cwd: "/tmp", pid: process.pid, machine: "test", joinedAt: new Date().toISOString() });
  expect(joined.status).toBe(200);
  const pipe = await open(a.sock);
  const peer = crypto.randomUUID();
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: peer, hubName: "far" });
  const now = new Date().toISOString();
  const row = { ownerHub: peer, seat: "pat@far", cli: "agent", cwd: "/", joinedAt: now, lastSeen: now, epoch: 1, groups: ["@far"], via: "join", state: "idle", since: now, source: "none", presenceN: 0, wake: "none" };
  expect((await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "row", row })).status).toBe(204);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "ack", n: 0 });
  await until(async () => (await api(a.sock, "GET", "/v0/who")).body.seats?.some((s: any) => s.seat === "pat@far") || null);

  expect(peers(a).rowOk({ ...row, groups: {} })).toBe(false);
  expect(peers(a).rowOk({ ...row, hooksSeen: {} })).toBe(false);
  expect((await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, { v: 0, type: "row", row: { ...row, deleted: true, groups: {} } })).status).toBe(204);
  const after = await api(a.sock, "GET", "/v0/who");
  expect(after.status).toBe(200);
  expect(after.body.seats?.some((s: any) => s.seat === "pat@far" || s.seat === "obj@far")).toBe(false);

  const evil = msg(peer, 1, "evil-from", { from: "evil@system" });
  const toHub = msg(peer, 2, "to-hub", { to: "hub@system" });
  const badKind = msg(peer, 3, "bad-kind", { kind: "nope" });
  const note = msg(peer, 4, "from-hub", { from: "hub@system", kind: "notice" });
  const traced = msg(peer, 5, "traced", { trace: "abc" });
  const bare = msg(peer, 6, "bare-kind");
  delete bare.message.kind;
  for (const frame of [evil, toHub, badKind, note, traced, bare]) {
    expect((await api(a.sock, "POST", `/v0/peer/frame?conn=${pipe.conn}`, frame)).status).toBe(204);
  }
  await until(async () => pipe.frames.some((f) => f.type === "ack" && f.n === 6) || null);
  expect(pipe.frames.some((f) => f.type === "error" && f.n === 1 && f.code === "bad_request" && f.message === "bad address")).toBe(true);
  expect(pipe.frames.some((f) => f.type === "error" && f.n === 2 && f.code === "bad_request" && f.message === "bad address")).toBe(true);
  expect(pipe.frames.some((f) => f.type === "error" && f.n === 3 && f.code === "bad_request" && f.message === "bad kind")).toBe(true);
  expect(pipe.frames.some((f) => f.type === "ack" && f.n === 3)).toBe(true);
  const inbox = await api(a.sock, "GET", `/v0/unread?seat=ann@lab&epoch=${joined.body.epoch}`);
  const messages = inbox.body.messages || [];
  const hubNote = messages.find((m: any) => m.messageId === note.message.messageId);
  const kept = messages.find((m: any) => m.messageId === traced.message.messageId);
  const omitted = messages.find((m: any) => m.messageId === bare.message.messageId);
  expect(hubNote?.from).toBe("hub@system");
  expect(hubNote?.kind).toBe("notice");
  expect(kept?.trace).toBe("abc");
  expect(kept?.fromHub).toBe(peer);
  expect(omitted).toBeUndefined();
  expect(pipe.frames.some(f => f.type === "error" && f.n === 6)).toBe(true);
  expect(messages.some((m: any) => m.text === "evil-from" || m.text === "to-hub" || m.text === "bad-kind")).toBe(false);
  expect(peers(a).st.conns.has(pipe.conn)).toBe(true);
}, 15000);
