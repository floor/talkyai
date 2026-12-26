import { afterEach, expect, test } from "bun:test";
process.env.TALKY_ALLOW_LINK_CMD = "1";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TalkyHub } from "../src/delivery/hub.ts";

const hubs: TalkyHub[] = [];

async function boot() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-r1-"));
  const prevHome = process.env.TALKYAI_HOME;
  const prevName = process.env.TALKY_HUB_NAME;
  process.env.TALKYAI_HOME = home;
  process.env.TALKY_HUB_NAME = "r1";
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
  return { hub, home, sock: path.join(home, "hub.sock"), peers: (hub as unknown as { peers: any }).peers };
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
  return { status: res.status, body: parsed, text };
}

async function join(sock: string, seat: string, extra: Record<string, unknown> = {}) {
  const r = await api(sock, "POST", "/v0/join", {
    seat, cli: "bun-test", cwd: "/tmp", pid: process.pid, machine: "test", joinedAt: new Date().toISOString(), ...extra,
  });
  if (r.status !== 200) throw new Error(`join ${seat} ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

function frames(peers: any, id: string) {
  return (peers.db.prep("SELECT frame FROM peer_outbox WHERE peer_id=? ORDER BY n").all(id) as { frame: string }[]).map((r) => r.frame);
}

function sentN(peers: any, id: string) {
  return Number((peers.db.prep("SELECT sent_n AS n FROM peer_ack WHERE peer_id=?").get(id) as { n?: number } | null)?.n) || 0;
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

test("inactive links drop out of group fan-out and a direct send to an unlinked peer is unknown", async () => {
  const { sock, peers } = await boot();
  const ann = await join(sock, "ann@lab");
  await join(sock, "bob@lab");
  const down = crypto.randomUUID();
  const up = crypto.randomUUID();
  peers.db.prep("INSERT INTO links (host, peer_id, active) VALUES (?, ?, 1)").run("down.example", down);
  peers.db.prep("INSERT INTO peer_outbox (peer_id, n, frame) VALUES (?, ?, ?)").run(down, 1, "preexisting");
  peers.db.prep("INSERT INTO peer_ack (peer_id, out_n, in_ack) VALUES (?, 1, 0)").run(down);
  peers.db.prep("INSERT INTO links (host, peer_id, active, cmd_json) VALUES (?, ?, 1, '[]')").run("up.example", up);
  expect(peers.unlink({ host: "down.example" }).ok).toBe(true);
  expect(frames(peers, down)).toEqual(["preexisting"]);
  const grouped = await api(sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, to: "@lab", text: "group-fan" });
  expect(grouped.status).toBe(200);
  expect(frames(peers, down)).toEqual(["preexisting"]);
  expect(frames(peers, up).some((f: string) => f.includes("group-fan"))).toBe(true);
  peers.saveCopy({
    seat: "pat@far", cli: "agent", cwd: "/", joinedAt: "2099-06-01T00:00:00.000Z", machine: "remote-box",
    groups: ["@far"], ownerHub: down, epoch: 4, state: "idle", since: "2099-06-01T00:00:00.000Z", source: "none", via: "join",
  });
  const copy = peers.db.getSeat("pat@far");
  expect(copy.machine).toBe("remote-box");
  expect(copy.joinedAt).toBe("2099-06-01T00:00:00.000Z");
  const direct = await api(sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, to: "pat@far", text: "direct-down" });
  expect(direct.status).toBe(404);
  expect(direct.body.error.code).toBe("unknown_address");
  expect(frames(peers, down)).toEqual(["preexisting"]);
  expect(frames(peers, up).some((f: string) => f.includes("direct-down"))).toBe(false);
});

test("an unlinked hello is refused and the dialer stays held until link", async () => {
  const { home, peers } = await boot();
  const id = crypto.randomUUID();
  peers.db.prep("INSERT INTO links (host, active, peer_id) VALUES (?, 0, ?)").run(`peer:${id}`, id);
  const sent: string[] = [];
  const accept: any = {
    id: "acc", role: "accept", host: null, peerId: "", closed: false, helloSent: false, helloDone: false,
    scanning: false, lastRx: Date.now(), buf: [], buffered: 0, sent: 0, snap: null,
  };
  accept.send = (line: string) => { sent.push(line); return Promise.resolve(); };
  peers.st.conns.set(accept.id, accept);
  peers.onHello(accept, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: id, hubName: "far" });
  await Promise.resolve();
  expect(sent.join("")).toContain('"code":"unlinked"');
  expect(accept.closed).toBe(true);
  expect(peers.st.held.has(`peer:${id}`)).toBe(true);

  const host = "down.example";
  const sleeper = path.join(home, "sleep.js");
  fs.writeFileSync(sleeper, "setInterval(() => {}, 1000);\n");
  peers.db.prep("INSERT INTO links (host, cmd_json, active) VALUES (?, ?, 1)").run(host, JSON.stringify([process.execPath, sleeper]));
  const dial: any = {
    id: "dial", role: "dial", host, peerId: "", closed: false, helloSent: true, helloDone: false,
    scanning: false, lastRx: Date.now(), buf: [], buffered: 0, sent: 0, snap: null, send: async () => {},
  };
  peers.st.conns.set(dial.id, dial);
  peers.ingest(dial, JSON.stringify({ v: 0, type: "error", code: "unlinked", message: "unlinked" }));
  expect(peers.st.held.has(host)).toBe(true);
  expect(dial.closed).toBe(true);
  peers.resume();
  expect([...peers.st.conns.values()].some((row: any) => row.host === host && !row.closed)).toBe(false);

  const peer = crypto.randomUUID();
  const hello = path.join(home, "hello.js");
  fs.writeFileSync(hello, `const peer = process.argv[2];
process.stdout.write(JSON.stringify({ v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: peer, hubName: "far" }) + "\\n");
console.log(JSON.stringify({ v: 0, type: "ack", n: 0 }));
setInterval(() => {}, 1000);
`);
  peers.st.held.add("speak.example");
  const out = await peers.linkHost({ host: "speak.example", cmd: [process.execPath, hello, peer] });
  expect(out.connected).toBe(true);
  expect(peers.st.held.has("speak.example")).toBe(false);
}, 10000);

test("a snapshot ack cannot retire frames beyond sent_n", async () => {
  const { peers } = await boot();
  const peer = crypto.randomUUID();
  const conn: any = {
    id: "ack", role: "accept", host: "ack.example", peerId: peer, peerName: "p", closed: false,
    helloSent: true, helloDone: true, scanning: false, lastRx: Date.now(), buf: [] as string[],
    buffered: 0, sent: 0, snap: new Set<string>(), sending: false,
  };
  peers.st.conns.set(conn.id, conn);
  peers.db.prep("INSERT INTO peer_outbox (peer_id, n, frame) VALUES (?, ?, ?)").run(peer, 1, JSON.stringify({ v: 0, type: "ping" }));
  peers.onAck(conn, { v: 0, type: "ack", n: 1 });
  expect(conn.closed).toBe(true);
  expect(peers.st.conns.has(conn.id)).toBe(false);
  expect(frames(peers, peer)).toHaveLength(1);
  expect(sentN(peers, peer)).toBe(0);
  expect(conn.snap).not.toBeNull();
});

test("a local join stores the server clock and epoch survives leave", async () => {
  const { sock, peers } = await boot();
  const forged = "2099-01-01T00:00:00.000Z";
  const first = await join(sock, "ann@lab", { machine: "forged-box", joinedAt: forged, session: "sess-1" });
  expect(first.row.machine).toBe(os.hostname());
  expect(Date.parse(first.row.joinedAt)).toBeLessThan(Date.parse(forged));
  expect(first.row.session).toBe("sess-1");
  expect(first.epoch).toBe(1);
  const second = await join(sock, "ann@lab", { machine: "other-box" });
  expect(second.row.session ?? null).toBeNull();
  expect(second.row.machine).toBe(os.hostname());
  expect(second.row.joinedAt > first.row.joinedAt).toBe(true);
  expect(second.epoch).toBe(2);
  expect((await api(sock, "POST", "/v0/leave", { seat: "ann@lab", epoch: second.epoch })).status).toBe(200);
  const third = await join(sock, "ann@lab", { joinedAt: "2020-01-01T00:00:00.000Z", machine: "forged-box" });
  expect(third.epoch).toBe(3);
  expect(third.row.machine).toBe(os.hostname());
  expect(Date.parse(third.row.joinedAt)).toBeGreaterThan(Date.parse("2020-01-01T00:00:00.000Z"));
  expect((peers.db.prep("SELECT epoch FROM seat_epoch WHERE seat=?").get("ann@lab") as { epoch: number }).epoch).toBe(3);
});

test("MSG-11/RATE-4: reserved fields fail before charging, unknown extensions survive", async () => {
  const { sock, peers } = await boot();
  const ann = await join(sock, "ann@lab");
  await join(sock, "bob@lab");
  const huge = await api(sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, to: "bob@lab", text: "ok", padding: "y".repeat(131072) });
  expect(huge.status).toBe(413);
  expect(huge.body.error.code).toBe("too_large");
  for (let i = 0; i < 20; i++) {
    const missed = await api(sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, to: "missing@lab", text: "nope" });
    expect(missed.status).toBe(404);
  }
  const marker = "FROMHUBSECRET";
  const forgedAt = "2099-01-01T00:00:00.000Z";
  const valid = { seat: "ann@lab", epoch: ann.epoch, to: "bob@lab", text: "kept", note: "kept-note" };
  for (const [k,v] of Object.entries({ fromHub: marker, seq: 99999, contextId: "CTXSECRET", sentAt: forgedAt })) {
    const bad = await api(sock, "POST", "/v0/send", { ...valid, [k]: v });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("bad_request");
  }
  const ok = await api(sock, "POST", "/v0/send", valid);
  expect(ok.status).toBe(200);
  expect(ok.body.sentAt).not.toBe(forgedAt);
  expect(ok.body.message.contextId).toBe(ok.body.messageId);
  expect(ok.body.message.note).toBe("kept-note");
  expect(JSON.stringify(ok.body)).not.toContain(marker);
  expect(JSON.stringify(ok.body)).not.toContain("CTXSECRET");
  const raw = peers.db.prep("SELECT extra_json, sent_at, context_id, seq FROM messages WHERE message_id=?").get(ok.body.messageId) as any;
  expect(String(raw.extra_json ?? "")).toContain("kept-note");
  expect(String(raw.extra_json ?? "")).not.toContain(marker);
  expect(String(raw.extra_json ?? "")).not.toContain("CTXSECRET");
  expect(raw.sent_at).not.toBe(forgedAt);
  expect(raw.context_id).toBe(ok.body.messageId);
  expect(Number(raw.seq)).not.toBe(99999);
  for (let i = 0; i < 19; i++) {
    const row = await api(sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, to: "bob@lab", text: `m${i}` });
    expect(row.status).toBe(200);
  }
  const limited = await api(sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, to: "bob@lab", text: "over" });
  expect(limited.status).toBe(429);
  expect(limited.body.error.code).toBe("rate_limited");
  const hist = await api(sock, "GET", "/v0/history", undefined, { seat: "bob@lab", epoch: "1" });
  expect(hist.body.messages.some((m: any) => m.text === "over")).toBe(false);
});

test("an empty recipient list does not answer a notice with another notice", async () => {
  const { sock, peers } = await boot();
  const ann = await join(sock, "ann@lab");
  await join(sock, "bob@lab");
  const sent = await api(sock, "POST", "/v0/send", { seat: "ann@lab", epoch: ann.epoch, to: "bob@lab", text: "hello" });
  expect(sent.status).toBe(200);
  const conn = crypto.randomUUID();
  const res = await fetch(`http://localhost/v0/peer/stream?conn=${conn}`, { unix: sock });
  const seen: any[] = [];
  const reader = readFrames(res, seen);
  const peer = crypto.randomUUID();
  expect((await api(sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: peer, hubName: "far" }))).status).toBe(204);
  await api(sock,"POST",`/v0/peer/frame?conn=${conn}`,{v:0,type:"ack",n:0});
  peers.db.prep("INSERT INTO expectations (message_id,peer_id) VALUES (?,?)").run(sent.body.messageId,peer);
  expect((await api(sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "recipients", n: 1, messageId: sent.body.messageId, seats: [] }))).status).toBe(204);
  const unread = async () => (await api(sock, "GET", "/v0/unread", undefined, { seat: "ann@lab", epoch: String(ann.epoch) })).body.messages || [];
  const notes = (await unread()).filter((m: any) => m.kind === "notice");
  expect(notes).toHaveLength(1);
  expect(notes[0].text).toBe("talky: bob@lab had no recipient");
  peers.db.prep("INSERT INTO expectations (message_id,peer_id) VALUES (?,?)").run(notes[0].messageId,peer);
  expect((await api(sock, "POST", `/v0/peer/frame?conn=${conn}`, JSON.stringify({ v: 0, type: "recipients", n: 2, messageId: notes[0].messageId, seats: [] }))).status).toBe(204);
  expect((await unread()).filter((m: any) => m.kind === "notice")).toHaveLength(1);
  await reader.stop();
  await reader.task;
});

test("topic and away stay a single line of at most 4096 bytes", async () => {
  const { sock } = await boot();
  const ann = await join(sock, "ann@lab");
  const auth = { seat: "ann@lab", epoch: ann.epoch };
  const line = "a".repeat(4096);
  expect((await api(sock, "POST", "/v0/away", { ...auth, reason: line })).status).toBe(200);
  const seat = async () => (await api(sock, "GET", "/v0/who")).body.seats.find((s: any) => s.seat === "ann@lab");
  expect((await seat()).away).toBe(line);
  expect((await api(sock, "POST", "/v0/away", { ...auth, reason: line + "a" })).status).toBe(413);
  expect((await api(sock, "POST", "/v0/away", { ...auth, reason: "bad\nline" })).status).toBe(400);
  expect((await api(sock, "POST", "/v0/away", { ...auth, reason: "bad\rline" })).status).toBe(400);
  expect((await api(sock, "POST", "/v0/away", { ...auth, reason: 7 })).status).toBe(400);
  expect((await seat()).away).toBe(line);
  expect((await api(sock, "POST", "/v0/away", { ...auth, reason: null })).status).toBe(200);
  expect((await seat()).away ?? null).toBeNull();
  expect((await api(sock, "POST", "/v0/topic", { ...auth, group: "@lab" })).status).toBe(200);
  expect((await api(sock, "GET", "/v0/who")).body.topics["@lab"]).toBe("");
  expect((await api(sock, "POST", "/v0/topic", { ...auth, group: "@lab", topic: line })).status).toBe(200);
  expect((await api(sock, "POST", "/v0/topic", { ...auth, group: "@lab", topic: line + "b" })).status).toBe(413);
  expect((await api(sock, "POST", "/v0/topic", { ...auth, group: "@lab", topic: "bad\nline" })).status).toBe(400);
  expect((await api(sock, "POST", "/v0/topic", { ...auth, group: "@lab", topic: 4 })).status).toBe(400);
  expect((await api(sock, "GET", "/v0/who")).body.topics["@lab"]).toBe(line);
});
