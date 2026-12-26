import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FRAME_LIMIT, peerLines } from "../../src/delivery/frames.ts";
import { HubDb } from "../../src/delivery/db.ts";
import { PeerEngine } from "../../src/delivery/peer-engine.ts";

const peer = crypto.randomUUID(), host = "remote.example";
const hello = { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: peer, hubName: "remote" };
const frame = (i: number) => ({ v: 0, type: "recipients", messageId: Bun.randomUUIDv7(), seats: [`person-${i}@lab`] });
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const range = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, i) => i + start);

const prevHome = process.env.TALKYAI_HOME;
let engine: PeerEngine, home: string;

function start() {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-pressure-"));
  process.env.TALKYAI_HOME = home;
  engine = new PeerEngine(new HubDb(), {
    wake: () => false, bind() {}, drop() {}, note() {}, scan: async () => ({ answered: false, seen: [] }),
  });
  engine.db.prep("INSERT INTO links (host, cmd_json) VALUES (?,?)").run(host, JSON.stringify(command));
  return engine;
}

afterEach(() => {
  engine.closeAll();
  expect(engine.timerCount()).toBe(0);
  engine.db.close();
  if (prevHome === undefined) delete process.env.TALKYAI_HOME;
  else process.env.TALKYAI_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const command = ["ssh", "-o", "BatchMode=yes", "--", host, "talky", "peer"];

// Control the two independent places where a subprocess pipe can stall.
function dial(stall: "write" | "flush") {
  const gate = Promise.withResolvers<void>(), exit = Promise.withResolvers<number>();
  const frames: Array<{ type: string; n?: number; seats?: string[] }> = [];
  const original = Bun.spawn;
  let blocked = false;
  try {
    Bun.spawn = (() => ({
      stdin: {
        write(line: string) {
          const f = JSON.parse(line);
          frames.push(f);
          blocked = f.type === "recipients";
          if (blocked && stall === "write") return gate.promise;
        },
        flush() { if (blocked && stall === "flush") return gate.promise; },
      },
      stdout: new ReadableStream({ start(ctrl) { ctrl.enqueue(Buffer.from(JSON.stringify(hello) + "\n" + JSON.stringify({ v: 0, type: "ack", n: (engine.db.prep("SELECT retired FROM peer_ack WHERE peer_id=?").get(peer) as any)?.retired || 0 }) + "\n")); } }),
      exited: exit.promise, kill() { exit.resolve(0); },
    })) as unknown as typeof Bun.spawn;
    const conn = engine.spawn(host, command)!;
    const numbers = () => frames.filter((f) => f.type === "recipients").map((f) => f.n);
    const ack = (n: number) => engine.ingest(conn, JSON.stringify({ v: 0, type: "ack", n }));
    return { gate, conn, frames, numbers, ack };
  } finally {
    Bun.spawn = original;
  }
}

for (const stall of ["write", "flush"] as const) {
  test(`PEER-9/12, BUD-15: stalled ${stall} bounds replay and live traffic, then drains in order`, async () => {
    const peers = start();
    peers.db.tx(() => range(1, 100).forEach((i) => peers.enqueue(peer, frame(i))));
    const { gate, conn, frames, numbers, ack } = dial(stall);
    await turn();
    expect(frames.map((f) => f.type)).toEqual(["hello", "ack", "recipients"]);
    expect(() => peers.db.tx(() => {
      peers.enqueue(peer, frame(999));
      throw new Error("rollback");
    })).toThrow("rollback");
    for (const i of range(101, 140)) peers.enqueue(peer, frame(i));
    await turn();
    expect(numbers()).toEqual([1]);
    expect(conn.buf).toHaveLength(0);
    expect(peers.links().links[0].pendingCount).toBe(140);
    expect(peers.timerCount()).toBe(1);

    gate.resolve();
    await turn();
    expect(numbers()).toEqual(range(1, 32));
    ack(10);
    ack(9);
    await turn();
    expect(numbers()).toEqual(range(1, 42));
    expect(peers.links().links[0].pendingCount).toBe(130);
    for (const n of [42, 74, 106, 138, 140]) {
      ack(n);
      await turn();
    }
    expect(numbers()).toEqual(range(1, 140));
    expect(frames.slice(2).map((f) => f.seats?.[0])).toEqual(range(1, 140).map((i) => `person-${i}@lab`));
    expect(peers.links().links[0].pendingCount).toBe(0);
    peers.unlink({ host });
    expect(peers.timerCount()).toBe(0);
  });
}

test("PEER-9/14: a rejected drain reconnects from the cumulative ACK with one retry timer", async () => {
  const peers = start();
  for (const i of range(1, 12)) peers.enqueue(peer, frame(i));
  const first = dial("write");
  first.gate.resolve();
  await turn();
  first.ack(7);
  peers.close(first.conn, "eof");
  const failed = dial("flush");
  await turn();
  expect(failed.numbers()).toEqual([8]);
  failed.gate.reject(new Error("broken pipe"));
  await turn();
  expect(failed.conn.closed).toBe(true);
  expect(peers.timerCount()).toBe(1);
  expect(peers.st.backoff.get(host)).toBe(2000);
  const retry = dial("write");
  retry.gate.resolve();
  await turn();
  expect(retry.numbers()).toEqual(range(8, 12));
  retry.ack(12);
  expect(peers.st.backoff.get(host)).toBe(0);
  expect(peers.links().links[0].pendingCount).toBe(0);
});

// Use an independent reader so the same framing error cannot pass at both ends.
// The first subprocess stops consuming stdin after ACK 3. The second requires
// every unacknowledged line, including the suffix enqueued during the stall.
function pipeReader(first: number, stopAfter?: number) {
  const script = `
    import { createInterface } from "node:readline";
    const lines = createInterface({ input: process.stdin });
    console.log(JSON.stringify(${JSON.stringify(hello)}));
    let next = ${first};
    console.log(JSON.stringify({ v: 0, type: "ack", n: next - 1 }));
    for await (const line of lines) {
      const f = JSON.parse(line);
      if (f.type !== "message") continue;
      if (f.n !== next || f.message.text !== next + ":" + "🌊".repeat(16000)) process.exit(1);
      console.log(JSON.stringify({ v: 0, type: "ack", n: next }));
      if (next++ === ${stopAfter ?? 0}) {
        lines.pause();
        await new Promise(() => {});
      }
    }
  `;
  const prior = process.env.TALKY_ALLOW_LINK_CMD;
  try {
    process.env.TALKY_ALLOW_LINK_CMD = "1";
    return engine.spawn(host, [process.execPath, "-e", script])!;
  } finally {
    if (prior === undefined) delete process.env.TALKY_ALLOW_LINK_CMD;
    else process.env.TALKY_ALLOW_LINK_CMD = prior;
  }
}

test("PEER-9/12: a full subprocess pipe replays from the last ACK without skipping live messages", async () => {
  const peers = start();
  const append = (start: number, end: number) => peers.db.tx(() => {
    for (const i of range(start, end)) {
      const messageId = Bun.randomUUIDv7();
      const message = { messageId, contextId: messageId, from: "a@lab", to: "b@lab", text: i + ":" + "🌊".repeat(16000) };
      peers.enqueue(peer, { v: 0, type: "message", message });
    }
  });
  const pending = () => (peers.db.prep("SELECT COUNT(*) AS n FROM peer_outbox").get() as { n: number }).n;
  append(1, 80);
  const deadline = Date.now() + 12000;
  const first = pipeReader(1, 3);
  while (!first.closed && pending() > 77 && Date.now() < deadline) await turn();
  expect(pending()).toBe(77);
  append(81, 90);
  await turn();
  expect(first.closed).toBe(false);
  expect(first.sending).toBe(true);
  expect(first.sent).toBeLessThan(3 + 32);
  expect(first.buf).toHaveLength(0);
  expect(pending()).toBe(87);

  peers.close(first, "eof");
  const second = pipeReader(4);
  while (!second.closed && pending() && Date.now() < deadline) await turn();
  expect(second.sent).toBe(90);
  expect(pending()).toBe(0);
  expect(peers.timerCount()).toBe(1);
}, 15000);

test("PEER-9, HTTP-26: a failed inbound commit cannot wake a waiter or publish an event", async () => {
  const peers = start(), seat = "reader@lab", calls: string[] = [];
  peers.db.upsertSeat({ seat, cli: "agent", cwd: "/", joinedAt: new Date().toISOString() });
  peers.hooks.wake = () => { calls.push("wake"); return true; };
  peers.hooks.event = (_, _msg, _seq, notified) => calls.push(notified ? "notified" : "stored");
  const { conn, gate } = dial("write");
  gate.resolve();
  await turn();
  const message = { messageId: Bun.randomUUIDv7(), contextId: Bun.randomUUIDv7(), kind: "message", sentAt: new Date().toISOString(), replyTo: null, from: "sender@lab", to: seat, text: "commit first" };
  const line = JSON.stringify({ v: 0, type: "message", n: 1, fromHubId: peer, message });
  const save = peers.setInAck;
  peers.setInAck = () => { throw new Error("storage failed"); };
  expect(() => peers.ingest(conn, line)).toThrow("storage failed");
  expect(peers.db.getUnreadForSeat(seat)).toHaveLength(0);
  expect(calls).toEqual([]);
  peers.setInAck = save;
  expect(conn.closed).toBe(true);
  const retry = dial("write");
  retry.gate.resolve();
  await turn();
  peers.ingest(retry.conn, line);
  peers.ingest(retry.conn, line);
  expect(calls).toEqual(["wake", "notified"]);
  expect(peers.db.getUnreadForSeat(seat)).toHaveLength(1);
});

test("PEER-9: an ACK beyond the live send window cannot discard unsent frames", async () => {
  const peers = start();
  peers.db.tx(() => range(1, 40).forEach((i) => peers.enqueue(peer, frame(i))));
  const { gate, ack, numbers } = dial("flush");
  await turn();
  ack(0);
  ack(40);
  expect(peers.links().links[0].pendingCount).toBe(40);
  gate.resolve();
  await turn();
  expect(numbers()).toEqual([1]);
  expect(peers.linkRow(host).error).toBe("history_mismatch");
  expect(peers.linkRow(host).active).toBe(0);
  expect(peers.links().links[0].pendingCount).toBe(40);
});

test("PEER-7: the byte limit excludes split CRLF and malformed UTF-8 cannot alter a frame", async () => {
  async function decode(...chunks: Uint8Array[]) {
    const lines: string[] = [];
    async function* input() { yield* chunks; }
    for await (const line of peerLines(input())) lines.push(line);
    return lines;
  }
  const exact = Buffer.from("🌊".repeat(FRAME_LIMIT / 4));
  const split = await decode(exact.subarray(0, 3), exact.subarray(3), Buffer.from("\r"), Buffer.from("\nnext\n"));
  expect(split).toEqual([exact.toString(), "next"]);
  expect(await decode(exact, Buffer.from("x\r\n"))).toEqual([]);
  expect(await decode(Buffer.from("ok\n"), Buffer.from([0xf0, 0x9f, 10]))).toEqual(["ok"]);
});
