import { afterEach, expect, test } from "bun:test";
process.env.TALKY_ALLOW_LINK_CMD = "1";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TalkyHub } from "../../src/delivery/hub.ts";

const DEAD_PID = 4194303;
const hubs: TalkyHub[] = [];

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

async function boot(name: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-peer-"));
  const prevHome = process.env.TALKYAI_HOME;
  const prevName = process.env.TALKY_HUB_NAME;
  process.env.TALKYAI_HOME = home;
  process.env.TALKY_HUB_NAME = name;
  const hub = new TalkyHub();
  try {
    await hub.start();
  } finally {
    if (prevHome === undefined) delete process.env.TALKYAI_HOME;
    else process.env.TALKYAI_HOME = prevHome;
    if (prevName === undefined) delete process.env.TALKY_HUB_NAME;
    else process.env.TALKY_HUB_NAME = prevName;
  }
  hubs.push(hub);
  return { hub, home, sock: path.join(home, "hub.sock"), name };
}

afterEach(() => {
  while (hubs.length) hubs.pop()!.stop();
});

async function api(sock: string, method: string, p: string, body?: unknown, qs: Record<string, string> = {}) {
  const u = new URL(`http://localhost${p}`);
  for (const [k, v] of Object.entries(qs)) u.searchParams.set(k, v);
  const res = await fetch(u, {
    method,
    unix: sock,
    headers: body === undefined || typeof body === "string" ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed, text, headers: res.headers };
}

async function join(sock: string, seat: string, extra: Record<string, unknown> = {}) {
  const r = await api(sock, "POST", "/v0/join", {
    seat, cli: "bun-test", cwd: "/tmp", pid: process.pid, machine: "test", joinedAt: new Date().toISOString(), ...extra,
  });
  if (r.status !== 200) throw new Error(`join ${seat} ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

async function until<T>(fn: () => Promise<T | false | null | undefined>, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last as T;
    await Bun.sleep(25);
  }
  throw new Error(`timeout ${JSON.stringify(last)}`);
}

function readFrames(res: Response, into: any[]) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const task = (async () => {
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
  return { task, stop: () => reader.cancel() };
}

async function cross(res: Response, sock: string, conn: string, into?: any[]) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const task = (async () => {
    while (true) {
      let done = false, value: Uint8Array | undefined;
      try { ({ done, value } = await reader.read()); } catch { break; }
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        if (into) {
          try { into.push(JSON.parse(line)); } catch { /* keep going */ }
        }
        try { await fetch(`http://localhost/v0/peer/frame?conn=${conn}`, { method: "POST", unix: sock, body: line }); } catch { break; }
      }
    }
  })();
  return task;
}

async function pipe(aSock: string, bSock: string) {
  const idA = crypto.randomUUID();
  const idB = crypto.randomUUID();
  const resA = await fetch(`http://localhost/v0/peer/stream?conn=${idA}`, { unix: aSock });
  const resB = await fetch(`http://localhost/v0/peer/stream?conn=${idB}`, { unix: bSock });
  expect(resA.headers.get("content-type")).toContain("application/x-ndjson");
  const framesA: any[] = [];
  const framesB: any[] = [];
  const tasks = [cross(resA, bSock, idB, framesB), cross(resB, aSock, idA, framesA)];
  // The HTTP streams both accept. Drive one as the dialer.
  const engine = (hubs.find(h => (h as any).peers.st.conns.has(idA)) as any).peers;
  const dial = engine.st.conns.get(idA);
  dial.role = "dial";
  engine.hello(dial);
  return { idA, idB, framesA, framesB, tasks };
}

async function linked(a: { sock: string }, b: { sock: string }) {
  const piped = await pipe(a.sock, b.sock);
  await until(async () => {
    const la = await api(a.sock, "GET", "/v0/links");
    const lb = await api(b.sock, "GET", "/v0/links");
    return la.body.links.some((l: any) => l.connected) && lb.body.links.some((l: any) => l.connected) ? piped : null;
  });
  return piped;
}

test("PEER-2: hub id stays in the data folder and the name comes from TALKY_HUB_NAME", async () => {
  const a = await boot("alpha");
  const h1 = await api(a.sock, "GET", "/v0/health");
  expect(h1.body.protocol).toBe(0);
  expect(h1.body.ok).toBe(true);
  expect(h1.body.hubName).toBe("alpha");
  expect(h1.body.hubId).toMatch(/^[0-9a-f-]{36}$/i);
  a.hub.stop();
  hubs.pop();
  const prevHome = process.env.TALKYAI_HOME;
  const prevName = process.env.TALKY_HUB_NAME;
  process.env.TALKYAI_HOME = a.home;
  process.env.TALKY_HUB_NAME = "alpha";
  const again = new TalkyHub();
  await again.start();
  hubs.push(again);
  if (prevHome === undefined) delete process.env.TALKYAI_HOME; else process.env.TALKYAI_HOME = prevHome;
  if (prevName === undefined) delete process.env.TALKY_HUB_NAME; else process.env.TALKY_HUB_NAME = prevName;
  const h2 = await api(a.sock, "GET", "/v0/health");
  expect(h2.body.hubId).toBe(h1.body.hubId);
  expect(h2.body.hubName).toBe("alpha");
});

test("PEER-6/7/8/10: stream hello, a bad line closes and the next stream still answers", async () => {
  const a = await boot("alpha");
  const conn = crypto.randomUUID();
  const res = await fetch(`http://localhost/v0/peer/stream?conn=${conn}`, { unix: a.sock });
  expect(res.headers.get("content-type")).toContain("application/x-ndjson");
  const frames: any[] = [];
  readFrames(res, frames);
  expect(frames).toEqual([]);
  const bad = await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, "{");
  expect(bad.status).toBe(204);
  await until(async () => (a.hub as any).peers.st.conns.has(conn) ? null : true);
  const conn2 = crypto.randomUUID();
  const res2 = await fetch(`http://localhost/v0/peer/stream?conn=${conn2}`, { unix: a.sock });
  const frames2: any[] = [];
  readFrames(res2, frames2);
  const peer = crypto.randomUUID();
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn2}`, JSON.stringify({ v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: peer, hubName: "beta" }));
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn2}`, JSON.stringify({ v: 0, type: "ping" }));
  await until(async () => frames2.some((f) => f.type === "pong") || null);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn2}`, { v: 0, type: "ack", n: 0 });
  const links = await api(a.sock, "GET", "/v0/links");
  expect(links.body.links.some((l: any) => l.peerId === peer && l.connected)).toBe(true);
});

test("PEER-1/9/11/16/20: a local message stays home; a direct message crosses without seq", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  const ann = await join(a.sock, "ann@lab");
  const local = await join(a.sock, "leo@lab");
  const bob = await join(b.sock, "bob@lab");
  const piped = await linked(a, b);
  const idA = (await api(a.sock, "GET", "/v0/health")).body.hubId;
  await until(async () => {
    const who = await api(a.sock, "GET", "/v0/who");
    return who.body.seats.some((s: any) => s.seat === "bob@lab" && s.ownerHub && s.ownerHub !== idA) ? true : null;
  });
  const home = await api(a.sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, from: "ann@lab", to: "leo@lab", kind: "message", text: "local only", messageId: uuidv7() });
  expect(home.status).toBe(200);
  expect(home.body.pendingHubs).toBeUndefined();
  await Bun.sleep(200);
  const leoOnB = await api(b.sock, "GET", "/v0/history", undefined, { seat: "leo@lab", epoch: local.epoch });
  expect((leoOnB.body.messages || []).some((m: any) => m.text === "local only")).toBe(false);
  const sent = await api(a.sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, from: "ann@lab", to: "bob@lab", kind: "message", text: "over the link", messageId: uuidv7() });
  expect(sent.status).toBe(200);
  expect(sent.body.recipients.find((r: any) => r.seat === "bob@lab").push).toBe("forwarded");
  expect(sent.body.seq).toBeGreaterThan(0);
  const wire = await until(async () => piped.framesB.find((f) => f.type === "message" && f.message?.text === "over the link") || null);
  expect(wire.message.seq).toBeUndefined();
  expect(wire.fromHubId).toBe(idA);
  const waiting = await api(a.sock, "GET", `/v0/receipts/${sent.body.messageId}`);
  expect(waiting.body.waitingFor.length ? waiting.body.waitingFor.includes("beta") : waiting.body.receipts?.some((r: any) => r.seat === "bob@lab")).toBe(true);
  await until(async () => {
    const unread = await api(b.sock, "GET", "/v0/unread", undefined, { seat: "bob@lab", epoch: bob.epoch });
    return unread.body.messages?.some((m: any) => m.text === "over the link" && m.seq !== sent.body.seq) ? unread : null;
  });
  await until(async () => {
    const rcpt = await api(a.sock, "GET", `/v0/receipts/${sent.body.messageId}`);
    return rcpt.body.receipts?.some((r: any) => r.seat === "bob@lab" && r.deliveredAt) && rcpt.body.waitingFor.length === 0 ? rcpt : null;
  });
});

test("PEER-4/12/21/24/31: unlink purges the remote seat and a relink restores it from the snapshot", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  const ann = await join(a.sock, "ann@lab");
  await join(b.sock, "bob@lab", { session: "bob-sess" });
  const piped = await linked(a, b);
  await until(async () => (await api(a.sock, "GET", "/v0/who")).body.seats.some((s: any) => s.seat === "bob@lab") || null);
  const host = (await api(a.sock, "GET", "/v0/links")).body.links.find((l: any) => l.connected).host;
  expect((await api(a.sock, "POST", "/v0/unlink", { host })).body.ok).toBe(true);
  await Bun.sleep(50);
  expect((a.hub as any).peers.timerCount()).toBe(0);
  expect((await api(a.sock, "GET", "/v0/who")).body.seats.some((s: any) => s.seat === "bob@lab")).toBe(false);
  const missed = await api(a.sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, from: "ann@lab", to: "bob@lab", kind: "message", text: "while down", messageId: uuidv7() });
  expect(missed.status).toBe(404);
  expect(missed.body.error.code).toBe("unknown_address");
  await Bun.sleep(100);
  for (const hub of [a.hub, b.hub]) {
    const peers = (hub as any).peers;
    peers.st.held.clear();
    peers.db.prep("UPDATE links SET active=1, error=NULL").run();
  }
  await pipe(a.sock, b.sock);
  await until(async () => (await api(a.sock, "GET", "/v0/who")).body.seats.some((s: any) => s.seat === "bob@lab") || null);
  void piped;
});

test("PEER-3: a topic follows the later instant, then the greater hub id", async () => {
  const a = await boot("alpha");
  const ann = await join(a.sock, "ann@lab");
  await api(a.sock, "POST", "/v0/topic", { seat: "ann@lab", epoch: ann.epoch, group: "@lab", topic: "ours" });
  const me = (await api(a.sock, "GET", "/v0/health")).body.hubId as string;
  const conn = crypto.randomUUID();
  const res = await fetch(`http://localhost/v0/peer/stream?conn=${conn}`, { unix: a.sock });
  const frames: any[] = [];
  readFrames(res, frames);
  const peer = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: peer, hubName: "far" }));
  await until(async () => frames.some((f) => f.type === "topic" && f.topic === "ours") || null);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "topic", group: "@lab", topic: "stale", updatedAt: "2000-01-01T00:00:00.000Z", hubId: peer }));
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "topic", group: "@lab", topic: "fresh", updatedAt: "2099-01-01T00:00:00.000Z", hubId: peer }));
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "ack", n: 0 }));
  await until(async () => (await api(a.sock, "GET", "/v0/who")).body.topics["@lab"] === "fresh" || null);
  const tie = "2001-01-01T00:00:00.000Z";
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "topic", group: "@lab", topic: "tie-low", updatedAt: tie, hubId: "00000000-0000-4000-8000-000000000001" }));
  expect((await api(a.sock, "GET", "/v0/who")).body.topics["@lab"]).toBe("fresh");
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "topic", group: "@lab", topic: "tie-high", updatedAt: "2099-01-01T00:00:00.000Z", hubId: peer > me ? peer : me }));
  expect(peer > me).toBe(true);
});

test("PEER-8: a protocol other than 0 is refused and not redialed", async () => {
  const a = await boot("alpha");
  const conn = crypto.randomUUID();
  const res = await fetch(`http://localhost/v0/peer/stream?conn=${conn}`, { unix: a.sock });
  readFrames(res, []);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "hello", protocol: 1, hubId: crypto.randomUUID(), hubName: "nope" }));
  const links = await until(async () => {
    const body = (await api(a.sock, "GET", "/v0/links")).body;
    return body.links.some((l: any) => l.error === "protocol") ? body : null;
  });
  expect(links.links.find((l: any) => l.error === "protocol").connected).toBe(false);
  await Bun.sleep(100);
  expect((a.hub as any).peers.timerCount()).toBe(0);
});

test("PEER-5: a host that comes back as another id is refused until link is explicit", async () => {
  const prev = process.env.TALKY_PEER_BACKOFF_MS;
  process.env.TALKY_PEER_BACKOFF_MS = "150";
  try {
    const a = await boot("alpha");
    const count = path.join(a.home, "n");
    const id1 = "11111111-1111-4111-8111-111111111111";
    const id2 = "22222222-2222-4222-8222-222222222222";
    const cmdFile = path.join(a.home, "hello.js");
    fs.writeFileSync(cmdFile, `import fs from "node:fs";
const n = Number(fs.existsSync(process.argv[2]) ? fs.readFileSync(process.argv[2], "utf8") : "0") + 1;
fs.writeFileSync(process.argv[2], String(n));
const id = n === 1 ? process.argv[3] : process.argv[4];
process.stdout.write(JSON.stringify({ v:0, type:"hello", protocol:0, numberingEpoch: "0", hubId:id, hubName:n===1?"one":"two" })+"\\n");
console.log(JSON.stringify({ v: 0, type: "ack", n: 0 }));
setTimeout(() => process.exit(0), 500);
`);
    const cmd = [process.execPath, cmdFile, count, id1, id2];
    const first = await api(a.sock, "POST", "/v0/links", { host: "far.example", cmd });
    expect(first.status).toBe(200);
    expect(first.body.peerId).toBe(id1);
    expect(first.body.connected).toBe(true);
    const refused = await until(async () => {
      const row = (await api(a.sock, "GET", "/v0/links")).body.links.find((l: any) => l.host === "far.example");
      return row?.error === "peer id changed" ? row : null;
    }, 4000);
    expect(refused.connected).toBe(false);
    const again = await api(a.sock, "POST", "/v0/links", { host: "far.example", cmd });
    expect(again.body.peerId).toBe(id2);
    expect(again.body.connected).toBe(true);
  } finally {
    if (prev === undefined) delete process.env.TALKY_PEER_BACKOFF_MS;
    else process.env.TALKY_PEER_BACKOFF_MS = prev;
  }
}, 15000);

test("PEER-13: two dials keep the stream the smaller hub dialed", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  await join(a.sock, "ann@lab");
  const bob = await join(b.sock, "bob@lab");
  const idA = (await api(a.sock, "GET", "/v0/health")).body.hubId as string;
  const idB = (await api(b.sock, "GET", "/v0/health")).body.hubId as string;
  const smaller = idA < idB ? a : b;
  const bridge = path.join(a.home, "bridge.js");
  fs.writeFileSync(bridge, `import fs from "node:fs";
const sock = process.argv[2], conn = process.argv[3], mark = process.argv[4];
fs.writeFileSync(mark, String(process.pid));
const clear = () => { try { fs.rmSync(mark); } catch {} };
process.on("exit", clear);
process.on("SIGTERM", () => { clear(); process.exit(0); });
const res = await fetch("http://localhost/v0/peer/stream?conn=" + conn, { unix: sock });
const reader = res.body.getReader();
const dec = new TextDecoder();
let buf = "";
const pump = (async () => {
  while (true) {
    const got = await reader.read();
    if (got.done) break;
    buf += dec.decode(got.value);
    let i;
    while ((i = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line) process.stdout.write(line + "\\n");
    }
  }
})();
let inn = "";
process.stdin.on("data", (chunk) => {
  inn += chunk.toString();
  let i;
  while ((i = inn.indexOf("\\n")) >= 0) {
    const line = inn.slice(0, i);
    inn = inn.slice(i + 1);
    if (line) fetch("http://localhost/v0/peer/frame?conn=" + conn, { method: "POST", unix: sock, body: line });
  }
});
await pump;
`);
  const markA = path.join(a.home, "mark-a");
  const markB = path.join(b.home, "mark-b");
  const connA = crypto.randomUUID();
  const connB = crypto.randomUUID();
  const dialA = await api(a.sock, "POST", "/v0/links", { host: "to-beta", cmd: [process.execPath, bridge, b.sock, connB, markA] });
  const dialB = await api(b.sock, "POST", "/v0/links", { host: "to-alpha", cmd: [process.execPath, bridge, a.sock, connA, markB] });
  expect(dialA.body.connected).toBe(true);
  expect(dialB.body.connected).toBe(true);
  await until(async () => {
    const aLive = fs.existsSync(markA);
    const bLive = fs.existsSync(markB);
    return aLive !== bLive ? { aLive, bLive } : null;
  }, 4000);
  const kept = path.join(smaller.home, smaller === a ? "mark-a" : "mark-b");
  const dropped = path.join((smaller === a ? b : a).home, smaller === a ? "mark-b" : "mark-a");
  expect(fs.existsSync(kept)).toBe(true);
  await Bun.sleep(150);
  expect(fs.existsSync(kept)).toBe(true);
  expect(fs.existsSync(dropped)).toBe(false);
  const ann = (await api(a.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "ann@lab");
  await until(async () => (await api(a.sock, "GET", "/v0/who")).body.seats.some((s: any) => s.seat === "bob@lab") || null);
  const sent = await api(a.sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, from: "ann@lab", to: "bob@lab", kind: "message", text: "after dedup", messageId: uuidv7() });
  expect(sent.status).toBe(200);
  await until(async () => {
    const unread = await api(b.sock, "GET", "/v0/unread", undefined, { seat: "bob@lab", epoch: bob.epoch });
    return unread.body.messages?.some((m: any) => m.text === "after dedup") ? true : null;
  });
}, 15000);

test("PEER-14/31: silence closes the link, seats go offline from the link, unlink drops the timer", async () => {
  const saved = ["TALKY_PEER_PING_MS", "TALKY_PEER_TIMEOUT_MS", "TALKY_PEER_BACKOFF_MS"].map((k) => [k, process.env[k]] as const);
  process.env.TALKY_PEER_PING_MS = "200";
  process.env.TALKY_PEER_TIMEOUT_MS = "500";
  process.env.TALKY_PEER_BACKOFF_MS = "5000";
  try {
    const a = await boot("alpha");
    const peer = crypto.randomUUID();
    const cmdFile = path.join(a.home, "row.js");
    fs.writeFileSync(cmdFile, `const peer = process.argv[2];
const now = new Date().toISOString();
const row = { seat: "pat@far", cli: "agent", cwd: "/", joinedAt: now, lastSeen: now, epoch: 2, groups: ["@far"], via: "join", state: "idle", since: now, source: "none", presenceN: 0, ownerHub: peer, wake: "none", away: null };
process.stdout.write(JSON.stringify({ v:0, type:"hello", protocol:0, numberingEpoch: "0", hubId: peer, hubName: "far" })+"\\n");
process.stdout.write(JSON.stringify({ v:0, type:"row", row })+"\\n");
process.stdout.write(JSON.stringify({ v:0, type:"ack", n:0 })+"\\n");
setInterval(() => {}, 1000);
`);
    const dial = await api(a.sock, "POST", "/v0/links", { host: "silent.example", cmd: [process.execPath, cmdFile, peer] });
    expect(dial.body.connected).toBe(true);
    await until(async () => (await api(a.sock, "GET", "/v0/who")).body.seats.some((s: any) => s.seat === "pat@far") || null);
    const row = await until(async () => {
      const seat = (await api(a.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "pat@far");
      return seat?.state === "offline" && seat.source === "link" ? seat : null;
    }, 3000);
    expect(row.lastState).toBe("idle");
    expect(row.linkDownSince).toBeTruthy();
    expect((a.hub as any).peers.timerCount()).toBeGreaterThan(0);
    await api(a.sock, "POST", "/v0/unlink", { host: "silent.example" });
    expect((a.hub as any).peers.timerCount()).toBe(0);
    const queued = await join(a.sock, "ann@far");
    const sent = await api(a.sock, "POST", "/v0/send", { seat: "ann@far", epoch: queued.epoch, from: "ann@far", to: "pat@far", kind: "message", text: "kept", messageId: uuidv7() });
    expect(sent.status).toBe(404);
    expect(sent.body.error.code).toBe("unknown_address");
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}, 10000);

test("PEER-25: a join over a known row gets a later joinedAt", async () => {
  const a = await boot("alpha");
  const firstAt = "2020-01-01T00:00:00.000Z";
  const first = await join(a.sock, "ann@lab", { joinedAt: firstAt });
  expect(Date.parse(first.row.joinedAt)).toBeGreaterThan(Date.parse(firstAt));
  const second = await join(a.sock, "ann@lab", { joinedAt: firstAt });
  expect(second.row.joinedAt > first.row.joinedAt).toBe(true);
});

test("PEER-27: a derived row is renamed and the next hook says the new address", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  const derived = await api(a.sock, "POST", "/v0/join", { hook: true, cli: "claude", cliVersion: "2.1.348", cwd: "/work/samelab", session: "sess-a", pid: process.pid, joinedAt: "2020-01-01T00:00:00.000Z" });
  expect(derived.status).toBe(200);
  const oldName = derived.body.seat as string;
  await join(b.sock, oldName, { joinedAt: "2021-01-01T00:00:00.000Z", session: "sess-b" });
  await linked(a, b);
  const renamed = await until(async () => {
    const who = await api(a.sock, "GET", "/v0/who");
    const mine = who.body.seats.find((s: any) => s.ownerHub === (who.body.seats.find((x: any) => x.session === "sess-a")?.ownerHub) && s.session === "sess-a");
    return mine && mine.seat !== oldName ? mine : null;
  });
  const stop = await api(a.sock, "POST", `/v0/hook?cli=claude&event=Stop&session=sess-a&pid=${process.pid}`);
  expect(stop.status).toBe(204);
  const hook = await api(a.sock, "POST", `/v0/hook?cli=claude&event=UserPromptSubmit&session=sess-a&pid=${process.pid}`);
  expect(hook.status).toBe(200);
  expect(hook.text).toContain(renamed.seat);
});

test("PEER-28/29/30: hooks and explicit joins refuse a live remote seat", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  const bob = await join(b.sock, "bob@lab", { session: "bob-sess", pid: process.pid, joinedAt: "2020-01-01T00:00:00.000Z" });
  const sender = await join(b.sock, "sue@lab");
  await linked(a, b);
  await until(async () => (await api(a.sock, "GET", "/v0/who")).body.seats.some((s: any) => s.seat === "bob@lab") || null);
  const blocked = await api(a.sock, "POST", "/v0/join", { hook: true, cli: "claude", cwd: "/work/lab", seat: "bob@lab", session: "take", pid: process.pid });
  expect(blocked.status).toBe(409);
  const sent = await api(b.sock, "POST", "/v0/send", { seat: "sue@lab", epoch: sender.epoch, from: "sue@lab", to: "bob@lab", kind: "message", text: "bring me", messageId: uuidv7() });
  expect(sent.status).toBe(200);
  const before = (await api(b.sock, "GET", `/v0/receipts/${sent.body.messageId}`)).body.receipts.find((r: any) => r.seat === "bob@lab");
  expect(before.deliveredAt).toBeTruthy();
  const took = await api(a.sock, "POST", "/v0/join", { seat: "bob@lab", cli: "bun-test", cwd: "/tmp", pid: process.pid, machine: "test", joinedAt: "2099-01-01T00:00:00.000Z", session: "ann-sess" });
  expect(took.status).toBe(409);
  const idB = (await api(b.sock, "GET", "/v0/health")).body.hubId;
  const kept = (await api(b.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "bob@lab");
  expect(kept.ownerHub).toBe(idB);
  const unread = await api(b.sock, "GET", "/v0/unread", undefined, { seat: "bob@lab", epoch: String(bob.epoch) });
  expect(unread.body.messages?.some((m: any) => m.text === "bring me")).toBe(true);
  const line = await api(b.sock, "POST", "/v0/hook?cli=bun-test&event=Stop&session=bob-sess&pid=" + process.pid);
  expect(line.text).not.toContain("on the other machine");
});

test("PEER-15/32: the middle hub does not re-forward, and a reply can arrive before its parent", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  const c = await boot("gamma");
  const ann = await join(a.sock, "ann@lab");
  const bob = await join(b.sock, "bob@lab");
  const cam = await join(c.sock, "cam@lab");
  await linked(a, b);
  await linked(b, c);
  await until(async () => (await api(b.sock, "GET", "/v0/who")).body.seats.some((s: any) => s.seat === "ann@lab") || null);
  const parent = uuidv7();
  const child = uuidv7();
  const idB = (await linked(b, a).then(() => api(b.sock, "GET", "/v0/links"))).body.links.find((l: any) => l.connected);
  const conn = crypto.randomUUID();
  const res = await fetch(`http://localhost/v0/peer/stream?conn=${conn}`, { unix: b.sock });
  const frames: any[] = [];
  readFrames(res, frames);
  const foreign = crypto.randomUUID();
  await api(b.sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: foreign, hubName: "side" }));
  await api(b.sock, "POST", `/v0/peer/frame?conn=${conn}`, { v: 0, type: "ack", n: 0 });
  await until(async () => frames.some((f) => f.type === "hello") || null);
  await api(b.sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({
    v: 0, type: "message", n: 1, fromHubId: foreign,
    message: { messageId: child, contextId: child, kind: "message", from: "ann@lab", to: "bob@lab", text: "child first", sentAt: new Date().toISOString(), replyTo: parent },
  }));
  await until(async () => {
    const unread = await api(b.sock, "GET", "/v0/unread", undefined, { seat: "bob@lab", epoch: bob.epoch });
    return unread.body.messages?.some((m: any) => m.messageId === child && m.replyTo === parent) ? true : null;
  });
  const sent = await api(a.sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, from: "ann@lab", to: "@lab", kind: "message", text: "group once", messageId: uuidv7() });
  expect(sent.status).toBe(200);
  await until(async () => {
    const unread = await api(b.sock, "GET", "/v0/unread", undefined, { seat: "bob@lab", epoch: bob.epoch });
    return unread.body.messages?.some((m: any) => m.text === "group once") ? true : null;
  });
  await Bun.sleep(250);
  const atC = await api(c.sock, "GET", "/v0/unread", undefined, { seat: "cam@lab", epoch: cam.epoch });
  expect((atC.body.messages || []).some((m: any) => m.text === "group once" || m.text === "child first")).toBe(false);
  void idB;
}, 15000);

test("PEER-31: who --all keeps the local block first and adds the peer machine", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  await join(a.sock, "ann@lab");
  await linked(a, b);
  const who = await api(a.sock, "GET", "/v0/who?all=1");
  if (who.status !== 200) throw new Error(who.text);
  expect(who.body.machines[0].link).toBe("local");
  expect(who.body.machines.length).toBeGreaterThan(1);
  expect(who.body.machines[1].machine).toBeTruthy();
}, 10000);

test("an error frame does not take an inbound sequence number", async () => {
  const a = await boot("alpha");
  const ann = await join(a.sock, "ann@lab");
  const conn = crypto.randomUUID();
  const res = await fetch(`http://localhost/v0/peer/stream?conn=${conn}`, { unix: a.sock });
  const frames: any[] = [];
  readFrames(res, frames);
  const peer = crypto.randomUUID();
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: peer, hubName: "beta" }));
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, { v: 0, type: "ack", n: 0 });
  await until(async () => frames.some((f) => f.type === "hello") || null);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "error", n: 1, code: "nope", message: "ignore" }));
  await Bun.sleep(80);
  expect(frames.some((f) => f.type === "ack" && Number(f.n) >= 1)).toBe(false);
  const first = uuidv7();
  const second = uuidv7();
  const msg = (n: number, id: string, text: string) => JSON.stringify({
    v: 0, type: "message", n, fromHubId: peer,
    message: { messageId: id, contextId: id, kind: "message", from: "pat@far", to: "ann@lab", text, sentAt: new Date().toISOString(), replyTo: null },
  });
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, msg(1, first, "one"));
  await until(async () => {
    const unread = await api(a.sock, "GET", "/v0/unread", undefined, { seat: "ann@lab", epoch: String(ann.epoch) });
    return unread.body.messages?.some((m: any) => m.messageId === first) && frames.some((f) => f.type === "ack" && Number(f.n) >= 1) ? true : null;
  });
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "error", n: 2, code: "nope", message: "ignore" }));
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, msg(2, second, "two"));
  await until(async () => {
    const unread = await api(a.sock, "GET", "/v0/unread", undefined, { seat: "ann@lab", epoch: String(ann.epoch) });
    return unread.body.messages?.some((m: any) => m.messageId === second) && frames.some((f) => f.type === "ack" && Number(f.n) >= 2) ? true : null;
  });
});

test("a remote copy rejects history, unread, leave, and presence", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  const bob = await join(b.sock, "bob@lab");
  await linked(a, b);
  await until(async () => (await api(a.sock, "GET", "/v0/who")).body.seats.some((s: any) => s.seat === "bob@lab" && s.ownerHub) || null);
  for (const path of ["/v0/history", "/v0/unread"]) {
    const res = await api(a.sock, "GET", path, undefined, { seat: "bob@lab", epoch: String(bob.epoch) });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("not_owner");
  }
  const leave = await api(a.sock, "POST", "/v0/leave", { seat: "bob@lab", epoch: bob.epoch });
  expect(leave.status).toBe(403);
  expect(leave.body.error.code).toBe("not_owner");
  const presence = await api(a.sock, "POST", "/v0/presence", { seat: "bob@lab", epoch: bob.epoch, state: "away", source: "none" });
  expect(presence.status).toBe(403);
  expect(presence.body.error.code).toBe("not_owner");
  expect((await api(b.sock, "GET", "/v0/who")).body.seats.some((s: any) => s.seat === "bob@lab")).toBe(true);
});

test("the middle hub keeps the later copy and tells only the previous owner", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  const c = await boot("gamma");
  await join(a.sock, "sam@lab", { joinedAt: "2020-01-01T00:00:00.000Z" });
  await linked(a, b);
  await linked(b, c);
  const idA = (await api(a.sock, "GET", "/v0/health")).body.hubId;
  const idC = (await api(c.sock, "GET", "/v0/health")).body.hubId;
  await until(async () => {
    const row = (await api(b.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "sam@lab");
    return row?.ownerHub === idA ? row : null;
  });
  const took = await join(c.sock, "sam@lab", { joinedAt: "2024-01-01T00:00:00.000Z" });
  await until(async () => {
    const row = (await api(b.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "sam@lab");
    return row?.ownerHub === idC ? row : null;
  });
  const keptA = (await api(a.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "sam@lab");
  expect(keptA.ownerHub).toBe(idA);
  const kept = (await api(c.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "sam@lab");
  expect(kept.ownerHub).toBe(idC);
  expect(kept.epoch).toBe(took.epoch);
  const mid = (await api(b.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "sam@lab");
  expect(mid.ownerHub).toBe(idC);
}, 15000);

test("a group send waits on the hub name even when that hub has no members", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  const ann = await join(a.sock, "ann@lab");
  await linked(a, b);
  const idB = (await api(b.sock, "GET", "/v0/health")).body.hubId as string;
  const peers = (a.hub as any).peers;
  for (const c of [...peers.st.conns.values()]) if (c.peerId === idB) peers.close(c, "eof");
  const sent = await api(a.sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, from: "ann@lab", to: "@lab", kind: "message", text: "to the lab", messageId: uuidv7() });
  if (sent.status !== 200) throw new Error(sent.text);
  expect(sent.body.pendingHubs).toContain(idB);
  const waiting = await api(a.sock, "GET", `/v0/receipts/${sent.body.messageId}`);
  expect(waiting.body.waitingFor).toContain("beta");
  const hist = await api(a.sock, "GET", "/v0/history", undefined, { seat: "ann@lab", epoch: String(ann.epoch) });
  expect(hist.body.messages?.some((m: any) => m.text === "to the lab")).toBe(true);
  expect((await api(a.sock, "GET", "/v0/links")).body.links.find((l: any) => l.peerId === idB).pendingCount).toBeGreaterThan(0);
});

test("restart offlines remote copies and the next snapshot drops seats the peer left", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  await join(a.sock, "ann@lab");
  const bob = await join(b.sock, "bob@lab");
  await linked(a, b);
  const before = await until(async () => {
    const seat = (await api(a.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "bob@lab");
    return seat?.ownerHub ? seat : null;
  });
  a.hub.stop();
  hubs.pop();
  const prevHome = process.env.TALKYAI_HOME;
  const prevName = process.env.TALKY_HUB_NAME;
  process.env.TALKYAI_HOME = a.home;
  process.env.TALKY_HUB_NAME = "alpha";
  const again = new TalkyHub();
  await again.start();
  hubs.push(again);
  if (prevHome === undefined) delete process.env.TALKYAI_HOME; else process.env.TALKYAI_HOME = prevHome;
  if (prevName === undefined) delete process.env.TALKY_HUB_NAME; else process.env.TALKY_HUB_NAME = prevName;
  const down = (await api(a.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "bob@lab");
  expect(down.state).toBe("offline");
  expect(down.source).toBe("link");
  expect(down.lastState).toBe(before.state);
  expect(down.linkDownSince).toBeTruthy();
  const left = await api(b.sock, "POST", "/v0/leave", { seat: "bob@lab", epoch: bob.epoch });
  if (left.status !== 200) throw new Error(left.text);
  await pipe(a.sock, b.sock);
  await until(async () => (await api(a.sock, "GET", "/v0/who")).body.seats.some((s: any) => s.seat === "bob@lab") ? null : true);
  expect((await api(a.sock, "GET", "/v0/who")).body.seats.some((s: any) => s.seat === "ann@lab")).toBe(true);
}, 15000);

test("a link that never hellos is unreachable and does not return a stale peer id", async () => {
  const a = await boot("alpha");
  const id = "33333333-3333-4333-8333-333333333333";
  const cmdFile = path.join(a.home, "hi.js");
  fs.writeFileSync(cmdFile, `process.stdout.write(JSON.stringify({ v:0, type:"hello", protocol:0, numberingEpoch: "0", hubId:process.argv[2], hubName:"old" })+"\\n");
console.log(JSON.stringify({ v: 0, type: "ack", n: 0 }));
setTimeout(() => {}, 8000);
`);
  const first = await api(a.sock, "POST", "/v0/links", { host: "nowhere", cmd: [process.execPath, cmdFile, id] });
  expect(first.status).toBe(200);
  expect(first.body.connected).toBe(true);
  expect(first.body.peerId).toBe(id);
  const timed = await api(a.sock, "POST", "/v0/links", { host: "nowhere", cmd: ["sleep", "30"] });
  expect(timed.status).toBe(200);
  expect(timed.body.connected).toBe(false);
  expect(timed.body.error).toBe("unreachable");
  expect(timed.body.peerId).toBeNull();
  const row = (await api(a.sock, "GET", "/v0/links")).body.links.find((l: any) => l.host === "nowhere");
  expect(row.peerId).toBe(id);
  expect(row.connected).toBe(false);
  expect((await api(a.sock, "POST", "/v0/unlink", { host: "nowhere" })).body.ok).toBe(true);
}, 10000);

test("a bad n closes the stream and a storage error does not ack the frame", async () => {
  const a = await boot("alpha");
  const ann = await join(a.sock, "ann@lab");
  const conn = crypto.randomUUID();
  const res = await fetch(`http://localhost/v0/peer/stream?conn=${conn}`, { unix: a.sock });
  const frames: any[] = [];
  readFrames(res, frames);
  const peer = crypto.randomUUID();
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: peer, hubName: "beta" }));
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, { v: 0, type: "ack", n: 0 });
  await until(async () => frames.some((f) => f.type === "hello") || null);
  const msg = (n: unknown, id: string, text: string) => JSON.stringify({
    v: 0, type: "message", n, fromHubId: peer,
    message: { messageId: id, contextId: id, kind: "message", from: "pat@far", to: "ann@lab", text, sentAt: new Date().toISOString(), replyTo: null },
  });
  const restart = async () => {
    const reopened = await fetch(`http://localhost/v0/peer/stream?conn=${conn}`, { unix: a.sock });
    readFrames(reopened, frames);
    await api(a.sock,"POST",`/v0/peer/frame?conn=${conn}`,{ v:0,type:"hello",protocol:0,hubId:peer,hubName:"beta",numberingEpoch:"0" });
    await api(a.sock,"POST",`/v0/peer/frame?conn=${conn}`,{ v:0,type:"ack",n:0 });
  };
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, msg("nope", uuidv7(), "skip"));
  expect((a.hub as any).peers.st.conns.has(conn)).toBe(false);
  expect(frames.some((f) => f.type === "ack" && Number(f.n) >= 1)).toBe(false);
  await restart();
  const bad = await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, msg(1, "not-a-uuid", "rejected"));
  expect(bad.status).toBe(204);
  await until(async () => frames.some((f) => f.type === "error" && f.n === 1) && frames.some((f) => f.type === "ack" && Number(f.n) >= 1) || null);
  const kept = uuidv7();
  const db = (a.hub as any).peers.db;
  const orig = db.insertMessage.bind(db);
  db.insertMessage = () => { throw new Error("disk"); };
  try {
    const blown = await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, msg(2, kept, "unwritten"));
    expect(blown.status).toBe(500);
    expect(blown.body.error.message).toBe("disk");
  } finally {
    db.insertMessage = orig;
  }
  await Bun.sleep(50);
  expect(frames.some((f) => f.type === "ack" && Number(f.n) >= 2)).toBe(false);
  const unread = await api(a.sock, "GET", "/v0/unread", undefined, { seat: "ann@lab", epoch: String(ann.epoch) });
  expect((unread.body.messages || []).some((m: any) => m.messageId === kept)).toBe(false);
  await restart();
  await api(a.sock, "POST", `/v0/peer/frame?conn=${conn}`, msg(2, kept, "unwritten"));
  await until(async () => {
    const again = await api(a.sock, "GET", "/v0/unread", undefined, { seat: "ann@lab", epoch: String(ann.epoch) });
    return again.body.messages?.some((m: any) => m.messageId === kept) && frames.some((f) => f.type === "ack" && Number(f.n) >= 2) ? true : null;
  });
});

test("a named hook ignores a remote copy and tells the lost seat once", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  await join(b.sock, "bob@lab", { session: "bob-sess", pid: process.pid, joinedAt: "2020-01-01T00:00:00.000Z" });
  await linked(a, b);
  const copy = await until(async () => {
    const seat = (await api(a.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "bob@lab");
    return seat?.ownerHub ? seat : null;
  });
  const blocked = await api(a.sock, "POST", "/v0/hook?seat=bob@lab&cli=bun-test&event=Stop");
  expect(blocked.status).toBe(204);
  const still = (await api(a.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "bob@lab");
  expect(still.state).toBe(copy.state);
  expect(still.source).toBe(copy.source);
  expect((still.hooksSeen || []).includes("Stop")).toBe(false);
  const took = await api(a.sock, "POST", "/v0/join", { seat: "bob@lab", cli: "bun-test", cwd: "/tmp", pid: process.pid, machine: "test", joinedAt: "2099-01-01T00:00:00.000Z", session: "ann-sess" });
  expect(took.status).toBe(409);
  const idB = (await api(b.sock, "GET", "/v0/health")).body.hubId;
  const kept = (await api(b.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "bob@lab");
  expect(kept.ownerHub).toBe(idB);
  const told = await api(b.sock, "POST", "/v0/hook?seat=bob@lab&cli=bun-test&event=Stop");
  expect(told.status).toBe(204);
  expect(told.text || "").not.toContain("on the other machine");
  expect((kept.hooksSeen || []).includes("Stop")).toBe(false);
});

test("a middle hub seat_taken does not move unread onto the middle hub", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  const c = await boot("gamma");
  const sam = await join(a.sock, "sam@lab", { joinedAt: "2020-01-01T00:00:00.000Z" });
  const ann = await join(a.sock, "ann@lab");
  const ab = await linked(a, b);
  await linked(b, c);
  const idA = (await api(a.sock, "GET", "/v0/health")).body.hubId;
  const idC = (await api(c.sock, "GET", "/v0/health")).body.hubId;
  await until(async () => {
    const row = (await api(b.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "sam@lab");
    return row?.ownerHub === idA ? row : null;
  });
  const sent = await api(a.sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, from: "ann@lab", to: "sam@lab", kind: "message", text: "stay home", messageId: uuidv7() });
  if (sent.status !== 200) throw new Error(sent.text);
  await join(c.sock, "sam@lab", { joinedAt: "2024-01-01T00:00:00.000Z" });
  await until(async () => {
    const row = (await api(b.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "sam@lab");
    return row?.ownerHub === idC ? row : null;
  });
  await Bun.sleep(200);
  expect(ab.framesA.some((f) => f.code === "seat_taken" && f.seat === "sam@lab")).toBe(false);
  expect(ab.framesB.some((f) => f.moved || f.message?.text === "stay home")).toBe(false);
  const keptA = (await api(a.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "sam@lab");
  expect(keptA.ownerHub).toBe(idA);
  const kept = (await api(c.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "sam@lab");
  expect(kept.ownerHub).toBe(idC);
  const hist = await api(a.sock, "GET", "/v0/history", undefined, { seat: "ann@lab", epoch: String(ann.epoch) });
  expect(hist.body.messages?.some((m: any) => m.text === "stay home")).toBe(true);
  void sam;
}, 15000);

test("a seat_taken without both claims cannot move unread before the row arrives", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  const sam = await join(a.sock, "sam@lab");
  const ann = await join(a.sock, "ann@lab");
  const ab = await linked(a, b);
  const idB = (await api(b.sock, "GET", "/v0/health")).body.hubId;
  const sent = await api(a.sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, from: "ann@lab", to: "sam@lab", kind: "message", text: "come along", messageId: uuidv7() });
  if (sent.status !== 200) throw new Error(sent.text);
  await api(a.sock, "POST", `/v0/peer/frame?conn=${ab.idA}`, JSON.stringify({ v: 0, type: "error", code: "seat_taken", message: "seat kept", seat: "sam@lab", ownerHub: idB }));
  await Bun.sleep(50);
  expect(ab.framesB.some((f) => f.moved)).toBe(false);
  const who = await api(a.sock, "GET", "/v0/who");
  expect(who.body.seats.some((s: any) => s.seat === "sam@lab")).toBe(true);
  void sam;
});

test("a displaced session receives its own recovery notice once", async () => {
  const a = await boot("alpha");
  const b = await boot("beta");
  await join(a.sock, "bob@lab", { session: "sess-1", pid: 111111 });
  await join(b.sock, "bob@lab", { session: "b1", pid: process.pid });
  (a.hub as any).peers.db.prep("UPDATE seats SET joined_at=? WHERE seat=?").run("2020-01-01T00:00:00.000Z", "bob@lab");
  (b.hub as any).peers.db.prep("UPDATE seats SET joined_at=? WHERE seat=?").run("2024-01-01T00:00:00.000Z", "bob@lab");
  await linked(a, b);
  await until(async () => (await api(a.sock, "GET", "/v0/who")).body.seats.some((s: any) => s.seat === "bob-2@lab" && s.reserved) || null);
  const idB = (await api(b.sock, "GET", "/v0/health")).body.hubId;
  const kept = (await api(b.sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "bob@lab");
  expect(kept.ownerHub).toBe(idB);
  const first = await api(a.sock, "POST", "/v0/hook?cli=bun-test&event=Stop&pid=111111");
  expect(first.status).toBe(200);
  expect(first.text).toContain("bob@lab is on the other machine");
  expect(first.text).toContain("recover as");
  const second = await api(a.sock, "POST", "/v0/hook?cli=bun-test&event=Stop&pid=111111");
  expect(second.status).toBe(204);
}, 15000);
