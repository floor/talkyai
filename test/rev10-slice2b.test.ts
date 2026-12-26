import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TalkyHub } from "../src/delivery/hub.ts";
import type { PeerEngine } from "../src/delivery/peer-engine.ts";
import { getProcessInfo } from "../src/shared/proc.ts";
import { uuidv7 } from "../src/shared/config.ts";

const cli = join(import.meta.dir, "../src/cli.ts");
const remote = crypto.randomUUID();
const original = process.env.TALKYAI_HOME;
const now = "2026-01-01T00:00:00.000Z";
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
let home: string, hub: TalkyHub, peers: PeerEngine;

async function start() {
  hub = new TalkyHub();
  await hub.start();
  peers = (hub as any).peers;
}

beforeEach(async () => {
  home = process.env.TALKYAI_HOME = mkdtempSync(join(tmpdir(), "talky-peer-"));
  await start();
});

afterEach(() => {
  hub.stop();
  if (original === undefined) delete process.env.TALKYAI_HOME;
  else process.env.TALKYAI_HOME = original;
  rmSync(home, { recursive: true, force: true });
});

async function api(path: string, body?: unknown) {
  const res = await fetch("http://localhost/v0/" + path, {
    unix: join(home, "hub.sock"), method: body ? "POST" : "GET", body: body && JSON.stringify(body),
  });
  return { status: res.status, data: res.status === 204 ? null : await res.json() as any };
}

const registration = { cli: "claude", cwd: "/lab", pid: process.pid, joinedAt: now };
const row = (seat = "pat@lab", epoch = 1) => ({
  ...registration, seat, ownerHub: remote, epoch, groups: ["@lab"], state: "working", since: now,
  source: "hook", presenceN: 4, wake: "none", via: "join",
});
const message = (to: string) => {
  const messageId = uuidv7();
  return { messageId, contextId: messageId, from: "pat@lab", to, kind: "message", sentAt: now, replyTo: null, text: "hello" };
};

function stream(epoch = "0", resetFrom?: string, id = remote) {
  const conn = peers.connFor(crypto.randomUUID(), "accept", null);
  const sent: any[] = [];
  conn.send = async (line: string) => { sent.push(JSON.parse(line)); };
  const send = (type: string, fields = {}) => peers.ingest(conn, JSON.stringify({ v: 0, type, ...fields }));
  send("hello", { protocol: 0, hubId: id, hubName: "remote", numberingEpoch: epoch, resetFrom });
  return { conn, sent, send, ack: (n = 0) => send("ack", { n }) };
}

test("DISC-3/4/11: /clear retains a deliberate move and fences the previous session", async () => {
  const startedAt = getProcessInfo(process.pid)!.startedAt;
  const rec = { ...registration, startedAt, session: "first" };
  await api("join", { ...rec, hook: true, seat: "initial@lab" });
  await api("join", { ...rec, seat: "chosen@lab", pids: [process.pid] });
  const end = `hook?pid=${process.pid}&cli=claude&session=first&event=SessionEnd`;
  expect((await api(end, {})).status).toBe(204);
  expect(peers.db.getSeat("chosen@lab")).toMatchObject({ state: "offline", pid: process.pid, startedAt });
  const proc = Bun.spawn([process.execPath, cli, "join", "--hook", "--pid", String(process.pid), "--cli", "claude", "--session", "second"],
    { env: { ...process.env, TALKY_SEAT: "bad address" }, stdout: "pipe" });
  expect(await proc.exited).toBe(0);
  expect(await new Response(proc.stdout).text()).toStartWith("chosen@lab ");
  await api(end, {});
  expect(peers.db.getSeat("chosen@lab")).toMatchObject({ via: "join", session: "second", state: "unknown" });
  expect(peers.db.getSeat("initial@lab")?.pid).toBeUndefined();
  expect((await api("join", { ...rec, hook: true, seat: "different@lab" })).data.seat).toBe("chosen@lab");
});

test("PEER-8/26–30: no partial conflicts, stale reports or remote inbox transfers", async () => {
  const orig = peers.db.upsertSeat({ ...registration, seat: "claude@lab", via: "seat", session: "local" });
  const msg = message(orig.seat);
  const seq = peers.db.insertMessage(msg);
  peers.db.upsertReceiptSent(msg.messageId, orig.seat, seq, now);
  const winner = row(orig.seat);
  const first = stream();
  first.send("row", { row: winner });
  first.send("ping");
  first.send("topic", { group: "@lab", topic: "pending", hubId: remote, updatedAt: now });
  first.send("pong");
  await turn();
  expect(first.sent.some(f => f.type === "pong")).toBe(true);
  expect(peers.db.getTopic("@lab")).toBeNull();
  expect(peers.db.getSeat(orig.seat)).toEqual(orig);
  first.send("ack", { n: 0, refused: [{ n: 1, code: "bad_request" }] });
  expect(first.conn.closed).toBe(true);
  expect(peers.db.getTopic("@lab")).toBeNull();
  expect(peers.db.getUnreadForSeat(orig.seat)).toHaveLength(1);
  const retry = stream();
  retry.ack();
  retry.send("error", { code: "seat_taken", message: "lost", seat: orig.seat, ownerHub: remote,
    winner: peers.claimOf(winner as any), loser: peers.claimOf(orig) });
  expect(peers.db.getSeat(orig.seat)).toEqual(orig);
  retry.send("row", { row: winner });
  const recovery = "claude-2@lab";
  expect(peers.db.getSeat(recovery)).toMatchObject({ reserved: true, state: "offline" });
  expect(peers.db.getSeat(recovery)?.pid).toBeUndefined();
  expect(peers.db.getSeat(recovery)?.session).toBeUndefined();
  expect(peers.db.getUnreadForSeat(recovery)[0]).toMatchObject({ seq, to: orig.seat, messageId: msg.messageId });
  expect(peers.db.getUnreadForSeat(orig.seat)).toHaveLength(0);
  expect((await api("join", { ...registration, hook: true, seat: recovery })).status).toBe(409);
  expect((await api("join", { ...registration, hook: true })).status).toBe(409);
  expect((await api("join", { ...registration, seat: recovery })).status).toBe(200);
  peers.db.markRead(msg.messageId, recovery, now);
  expect((await api("receipts/" + msg.messageId)).data.receipts[0]).toMatchObject({ hubId: peers.hubId, seat: orig.seat, seq });
  await turn();
  expect(retry.sent.some(f => f.row?.deleted && f.row.epoch === orig.epoch)).toBe(true);
});

test("PEER-8: rollback leaves the original claim and emits no tombstone or recovery hint", async () => {
  const original = peers.db.upsertSeat({ ...registration, seat: "a@lab", via: "seat" });
  const pipe = stream();
  pipe.send("row", { row: row(original.seat) });
  peers.db.prep("CREATE TRIGGER stop_copy BEFORE INSERT ON seats WHEN NEW.seat='a@lab' BEGIN SELECT RAISE(ABORT,'rollback'); END").run();
  expect(() => pipe.ack()).toThrow("rollback");
  await turn();
  expect(pipe.conn.closed).toBe(true);
  expect(peers.db.listSeats()).toEqual([original]);
  expect(peers.st.lost.size).toBe(0);
  expect(pipe.sent.some(f => f.row?.deleted)).toBe(false);
});

test("PEER-3/11/26: owner-local presence, exact tombstones and original writer survive a snapshot", () => {
  const pipe = stream(), writer = crypto.randomUUID();
  pipe.send("row", { row: row("b@lab", 3) });
  const future = "2099-01-01T00:00:00.000Z";
  pipe.send("topic", { group: "@lab", topic: "first", updatedAt: future, hubId: writer });
  pipe.ack();
  pipe.send("row", { row: { ...row("b@lab", 3), presenceN: 2, state: "idle" } });
  pipe.send("row", { row: { seat: "b@lab", ownerHub: remote, epoch: 2, deleted: true } });
  expect(peers.db.getSeat("b@lab")?.state).toBe("working");
  pipe.send("row", { row: { ...row("b@lab", 4), presenceN: 1, state: "idle" } });
  expect(peers.db.getSeat("b@lab")?.state).toBe("idle");
  const topic = () => Array.from(peers.snapshot(), line => JSON.parse(line)).find(f => f.type === "topic");
  expect(topic()).toMatchObject({ hubId: writer, updatedAt: future });
  peers.db.setTopic("@lab", "second");
  expect(topic()).toMatchObject({ hubId: peers.hubId, updatedAt: "2099-01-01T00:00:00.001Z" });
  pipe.send("row", { row: { seat: "b@lab", ownerHub: remote, epoch: 4, deleted: true } });
  expect(peers.db.getSeat("b@lab")).toBeNull();
});

test("PEER-4/31: revocation covers aliases, survives restart and needs local rearming", async () => {
  const pipe = stream();
  pipe.send("row", { row: row() });
  pipe.ack();
  peers.db.prep("INSERT INTO links(host,peer_id) VALUES ('alias',?)").run(remote);
  peers.enqueue(remote, { type: "recipients", v: 0, messageId: uuidv7(), seats: [] });
  peers.unlink({ host: "alias" });
  expect(pipe.conn.closed).toBe(true);
  expect(peers.db.getSeat("pat@lab")).toBeNull();
  expect(peers.peerIds()).toEqual([]);
  expect(peers.links().links.every(l => l.pendingCount === 1 && !l.active)).toBe(true);
  hub.stop();
  await start();
  expect(stream().sent[0].code).toBe("unlinked");
  expect(await peers.linkHost({ host: remote })).toMatchObject({ dial: false, connected: false, peerId: remote });
  expect(peers.timerCount()).toBe(0);
  expect((await peers.linkHost({ host: crypto.randomUUID() })).error).toBe("unknown peer");
  const dial = peers.connFor(crypto.randomUUID(), "dial", "alias");
  peers.ingest(dial, JSON.stringify({ v: 0, type: "error", code: "unlinked", message: "unlinked" }));
  hub.stop();
  await start();
  expect(peers.links().links.every(l => !l.active && l.error === "unlinked")).toBe(true);
});

test("PEER-9: history mismatch suspends, reset from a different epoch commits once and preserves every frame", async () => {
  const pipe = stream();
  pipe.ack();
  const host = pipe.conn.host!;
  const id = uuidv7();
  peers.db.prep("INSERT INTO peer_ack(peer_id,in_ack,out_n,retired,sent_n) VALUES (?,7,100,100,100)").run(remote);
  for (const event of ["delivered","read"]) peers.enqueue(remote, { type: "receipt", v: 0, messageId: id, seat: "b@lab", event, at: now });
  await turn();
  peers.close(pipe.conn, "eof");
  const stale = stream();
  stale.ack(97);
  expect(stale.conn.closed).toBe(true);
  expect(peers.linkRow(host).error).toBe("history_mismatch");
  const numbers = () => peers.db.prep("SELECT n FROM peer_outbox WHERE peer_id=? ORDER BY n").values(remote);
  expect(numbers()).toEqual([[101],[102]]);
  const next = crypto.randomUUID(), from = crypto.randomUUID();
  const lost = stream(next, from);
  await turn();
  expect(lost.sent.map(f => f.type)).toEqual(["hello", "ack"]);
  expect(lost.sent[0].numberingEpoch).toBe(next);
  expect(lost.sent[1].n).toBe(0);
  peers.close(lost.conn, "abort");
  expect(peers.inAck(remote)).toBe(7);
  expect(numbers()).toEqual([[101],[102]]);
  const retry = stream(next, from);
  retry.ack();
  await turn();
  expect(peers.linkRow(host).epoch).toBe(next);
  expect(peers.inAck(remote)).toBe(0);
  expect(numbers()).toEqual([[1],[2]]);
  expect(retry.sent.filter(f => f.type === "receipt").map(f => f.event)).toEqual(["delivered","read"]);
  retry.ack(1);
  peers.close(retry.conn, "eof");
  const again = stream(next, from);
  again.ack(1);
  expect(numbers()).toEqual([[2]]);
  stale.ack(2);
  expect(numbers()).toEqual([[2]]);
});

test("PEER-9/10: numbered rejection is ordered and the last 32 outcomes survive restart", async () => {
  const pipe = stream();
  pipe.ack();
  pipe.send("unknown", { n: 2 });
  expect(peers.inAck(remote)).toBe(0);
  pipe.send("message", { n: 1, fromHubId: remote, moved: {}, message: message("a@lab") });
  for (let n = 3; n <= 35; n++) pipe.send("unknown", { n });
  pipe.send("unknown", { n: 1 });
  await turn();
  expect(pipe.sent.slice(2, 6).map(f => [f.type,f.n])).toEqual([["error",1],["ack",1],["error",2],["ack",2]]);
  const ack = pipe.sent.at(-1);
  expect(ack.n).toBe(35);
  expect(ack.refused).toHaveLength(32);
  expect(ack.refused[0]).toEqual({ n: 4, code: "bad_request" });
  hub.stop();
  await start();
  const resumed = stream();
  await turn();
  expect(resumed.sent.at(-1)).toEqual(ack);
  resumed.ack();
  resumed.send("message", { n: -1 });
  expect(resumed.conn.closed).toBe(true);
  expect(peers.inAck(remote)).toBe(35);
});

test("PEER-9: replay after a reset uses original recipients, including an empty selection", async () => {
  peers.db.upsertSeat({ ...registration, seat: "a@lab" });
  const a = stream();
  a.ack();
  const group = message("@lab"), empty = message("b@lab");
  const deliver = (pipe: ReturnType<typeof stream>) => {
    pipe.send("message", { n: 1, fromHubId: remote, message: group });
    pipe.send("message", { n: 2, fromHubId: remote, message: empty });
  };
  deliver(a);
  peers.db.markRead(group.messageId, "a@lab", now);
  await turn();
  a.ack(a.conn.sent);
  peers.close(a.conn, "eof");
  peers.db.upsertSeat({ ...registration, seat: "b@lab" });
  const replay = stream(crypto.randomUUID(), "0");
  replay.ack();
  deliver(replay);
  await turn();
  expect(replay.sent.filter(f => f.type === "recipients").map(f => f.seats)).toEqual([["a@lab"],[]]);
  expect(replay.sent.some(f => f.type === "receipt" && f.event === "read")).toBe(true);
  expect(peers.db.countUnreadForSeat("b@lab")).toBe(0);
  expect(peers.db.getHistory("a@lab")).toHaveLength(1);
});

test("HTTP-14: two accepting hubs can report the same name without sharing receipt state", async () => {
  const local = peers.db.upsertSeat({ ...registration, seat: "a@lab" });
  peers.db.upsertSeat({ ...registration, seat: "b@lab" });
  const pipe = stream();
  pipe.ack();
  const { data: { messageId } } = await api("send", { seat: local.seat, epoch: local.epoch, to: "@lab", text: "hi" });
  pipe.send("recipients", { n: 1, messageId, seats: ["b@lab"] });
  for (const n of [2,3]) pipe.send("receipt", { n, messageId, seat: "b@lab", event: "notified", at: now });
  pipe.send("receipt", { n: 4, messageId, seat: "b@lab", event: "read", at: now });
  const { data } = await api("receipts/" + messageId);
  expect(data.receipts).toHaveLength(2);
  expect(data.receipts.find((r: any) => r.hubId === peers.hubId).readAt).toBeNull();
  expect(data.receipts.find((r: any) => r.hubId === remote).notifiedCount).toBe(1);
  expect(peers.db.countUnreadForSeat("b@lab")).toBe(1);
});

for (const mode of ["recipients", "receipt", "unknown", "ack", "error"]) {
  test(`PEER-10: ${mode} failure interrupts send --wait and survives restart`, async () => {
    peers.db.upsertSeat({ ...registration, seat: "a@lab" });
    const pipe = stream();
    pipe.send("row", { row: row() });
    pipe.ack();
    const issued = Promise.withResolvers<string>();
    const write = pipe.conn.send!;
    pipe.conn.send = async line => {
      await write(line);
      const frame = JSON.parse(line);
      if (frame.type === "message") issued.resolve(frame.message.messageId);
    };
    const proc = Bun.spawn([process.execPath, cli, "send", "--as", "a@lab", "--wait=5", "pat@lab", "hello"], {
      env: { ...process.env, TALKYAI_HOME: home }, stdout: "pipe", stderr: "pipe",
    });
    const messageId = await Promise.race([issued.promise, proc.exited.then(() => {
      throw new Error("send exited before dispatch");
    })]);
    if (mode === "receipt") {
      pipe.send("recipients", { n: 1, messageId, seats: ["pat@lab"] });
      pipe.send("receipt", { n: 2, messageId, seat: "pat@lab", event: "read", at: "bad" });
    } else if (mode === "ack") pipe.send("ack", { n: 1, refused: [{ n: 1, code: "bad_request" }] });
    else if (mode === "error") {
      pipe.send("error", { n: 1, code: "bad_request", message: "failed" });
      expect(peers.links().links[0].pendingCount).toBe(1);
      pipe.ack(1);
    } else pipe.send("recipients", { n: 1, messageId: mode === "unknown" ? null : messageId, seats: [null] });
    expect(await proc.exited).toBe(1);
    expect(await new Response(proc.stderr).text()).toContain(mode === "unknown" ? "unresolved" : "refused");
    hub.stop();
    await start();
    const { data } = await api("receipts/" + messageId);
    expect(data.waitingFor).toEqual([]);
    if (mode === "unknown") {
      expect(data.unresolvedPeers).toEqual([remote]);
      expect(peers.links().links[0].error).toBe("bad_request");
    } else expect(data.refused).toEqual([{ peerId: remote, code: "bad_request" }]);
    expect(data.receipts).toHaveLength(mode === "receipt" ? 1 : 0);
  }, 10000);
}

test("PEER-7: scan overflow returns an explicit negative answer and oversized row fields roll back", async () => {
  const pipe = stream();
  pipe.ack();
  const seen = { cli: "claude", pid: 1, startedAt: "", cwd: "/lab", suggestedSeat: "a@lab" };
  for (const entries of [Array(1001).fill(seen), Array(100).fill({ ...seen, cwd: "a".repeat(4096) })]) {
    peers.hooks.scan = async () => ({ answered: true, seen: entries });
    pipe.send("scan-ask", { id: "request" });
    await turn();
    expect(pipe.sent.at(-1)).toMatchObject({ type: "scan-answer", answered: false, seen: [] });
  }
  const seat = "a@lab", huge = "x".repeat(4097);
  const rec = peers.db.upsertSeat({ ...registration, seat });
  expect((await api("join", { ...registration, seat, model: huge })).status).toBe(413);
  expect((await api("presence", { seat, epoch: rec.epoch, hook: huge })).status).toBe(413);
  expect((await api("away", { seat, epoch: rec.epoch, reason: huge })).status).toBe(413);
  expect(peers.db.getSeat(seat)).toEqual(rec);
});

test("PEER-5/8: an incomplete replacement leaves the old pin, copies and expectations alone", async () => {
  const prior = stream();
  prior.send("row", { row: row() });
  prior.ack();
  const host = prior.conn.host!;
  const old = uuidv7();
  peers.db.prep("INSERT INTO expectations(message_id,peer_id) VALUES (?,?)").run(old,remote);
  peers.enqueue(remote, { v: 0, type: "message", message: { ...message("pat@lab"), messageId: old } });
  await turn();
  peers.close(prior.conn,"eof");
  peers.db.prep("UPDATE links SET accept_new=1 WHERE host=?").run(host);
  const replacement = crypto.randomUUID();
  const dial = () => {
    const c = peers.connFor(crypto.randomUUID(), "dial", host);
    c.send = async () => {};
    peers.hello(c);
    peers.ingest(c, JSON.stringify({ v: 0, type: "hello", protocol: 0, hubId: replacement, hubName: "next", numberingEpoch: "0" }));
    return c;
  };
  const failed = dial();
  peers.close(failed, "eof");
  expect(peers.linkRow(host).peer_id).toBe(remote);
  expect(peers.db.getSeat("pat@lab")?.ownerHub).toBe(remote);
  expect(peers.unresolved(old)).toEqual([]);
  const ok = dial();
  peers.ingest(ok, JSON.stringify({ v: 0, type: "ack", n: 0 }));
  await turn();
  expect(peers.linkRow(host).peer_id).toBe(replacement);
  expect(peers.db.getSeat("pat@lab")).toBeNull();
  expect(peers.unresolved(old)).toEqual([remote]);
  expect(ok.sent).toBe(0);
  expect(peers.db.prep("SELECT peer_id FROM peer_outbox").values()).toEqual([[remote]]);
});

test("PEER-7/9: dial EOF discards a partial line and a manual proposal persists across retry", async () => {
  const host = "peer.example";
  peers.db.prep("INSERT INTO links(host,peer_id,error,active,epoch) VALUES (?,?,'history_mismatch',0,'0')").run(host,remote);
  peers.proposeReset(peers.linkRow(host));
  const epoch = peers.linkRow(host).reset_epoch;
  expect(epoch).toBeTruthy();
  const interrupted = peers.connFor(crypto.randomUUID(),"dial",host);
  const hello = JSON.stringify({ v: 0, type: "hello", hubId: remote, hubName: "remote", protocol: 0, numberingEpoch: epoch });
  await peers.readProc(interrupted, new ReadableStream({ start(ctrl) { ctrl.enqueue(Buffer.from(hello)); ctrl.close(); } }));
  expect(interrupted.helloDone).toBe(false);
  hub.stop();
  await start();
  peers.proposeReset(peers.linkRow(host));
  expect(peers.linkRow(host).reset_epoch).toBe(epoch);
  const dial = peers.connFor(crypto.randomUUID(),"dial",host);
  peers.hello(dial);
  expect(JSON.parse(dial.buf[0])).toMatchObject({ numberingEpoch: epoch, resetFrom: "0" });
  peers.db.prep("UPDATE links SET active=1,error=NULL WHERE host=?").run(host);
  peers.ingest(dial,hello);
  const zero = JSON.stringify({ v: 0, type: "ack", n: 0 });
  peers.ingest(dial,zero);
  expect(peers.linkRow(host).epoch).toBe(epoch);
  expect(peers.linkRow(host).reset_epoch).toBe(epoch);
  peers.ingest(dial,zero);
  expect(peers.linkRow(host).reset_epoch).toBeNull();
});

const addr = "local@lab";
const auth = { seat: addr, epoch: 1 };
const register = (extra = {}) => api("join", { ...registration, seat: addr, ...extra });
const sendLocal = (text = "message body") => api("send", { ...auth, to: addr, text });
const prompt = (event: string) => fetch(`http://localhost/v0/hook?pid=${process.pid}&event=${event}&cli=auto`, {
  unix: join(home, "hub.sock"), method: "POST",
});

test("REG-5: join propagates build evidence and a replacement cannot inherit it", async () => {
  const cmd = Bun.spawn([process.execPath, cli, "join", addr, "--cli", "claude", "--cli-version", "2.1.348", "--pid", String(process.pid)], { stdout: "ignore", env: { ...process.env, TALKYAI_HOME: home } });
  expect(await cmd.exited).toBe(0);
  expect(peers.db.getSeat(addr)?.cliVersion).toBe("2.1.348");
  expect((await register()).data.row.cliVersion).toBeUndefined();
});

test("WAKE-4: unknown, changed and unmeasured builds cannot obtain a body or token", async () => {
  await register({ cliVersion: "2.1.348" });
  await sendLocal();
  for (const options of [{}, { cliVersion: "2.1.349" }, { cli: "codex", cliVersion: "0.177.3" }]) {
    const r = await register(options);
    expect(r.data.row.cliVersion).toBe(options.cliVersion);
    const res = await prompt("UserPromptSubmit");
    expect(res.headers.has("Talky-Offer")).toBeFalse();
    expect((await res.json() as any).hookSpecificOutput.additionalContext).toBe("Run talky unread.");
  }
  expect(peers.db.countUnreadForSeat(addr)).toBe(1);
});

for (const { cli, cliVersion, mode, hook, hold } of [
  { cli: "claude", cliVersion: "2.1.348", mode: "listener", hook: "listener", hold: null },
  { cli: "agy", cliVersion: "1.5.32", mode: "hold", hook: "Stop", hold: "1" },
]) {
  test(`WAKE-4/10: ${cli} routes oversized pointers through ${mode} and stops at three`, async () => {
    await register({ cli, cliVersion });
    const id = (await sendLocal("a".repeat(9000))).data.messageId;
    for (let n = 1; n <= 4; n++) {
      const r = await prompt("Stop");
      expect(r.status).toBe(204);
      expect(r.headers.get("Talky-Hold")).toBe(hold);
      const w = await api(`wait?seat=${addr}&epoch=1&mode=${mode}&hook=${hook}&pid=${process.pid}&cli=${cli}&timeout=1`);
      expect(w.status).toBe(n <= 3 ? 200 : 204);
      if (w.data) {
        const payload = JSON.parse(w.data.output);
        expect(mode === "listener" ? payload.hookSpecificOutput.additionalContext : payload.reason).toBe("Run talky unread.");
      }
      expect(peers.db.getReceipts(id)[0]).toMatchObject({ notifiedCount: Math.min(n, 3), readAt: null });
      (hub as any).hookShownHold.clear();
    }
  });
}

for (const [cliVersion, kind] of [["unknown", "message"], ["2.1.348", "notice"]]) {
  test(`WAKE-10: Claude ${cliVersion} Stop skips synchronous hold for an oversized ${kind}`, async () => {
    await register({ cliVersion });
    expect((await api("send", { ...auth, to: addr, kind, text: "x".repeat(9000) })).status).toBe(200);
    const r = await prompt("Stop");
    expect(r.status).toBe(204);
    expect(r.headers.has("Talky-Hold")).toBeFalse();
  });
}

test("RCPT-7: reject a failed stdout write callback", async () => {
  const proc = Bun.spawn([process.execPath, "-e", `
    import { writeOutput } from ${JSON.stringify(join(import.meta.dir, "../src/delivery/client.ts"))};
    process.stdout.write = (_, cb) => { cb(new Error("broken pipe")); return false; };
    process.exit(await writeOutput("payload").then(() => 1, () => 0));
  `]);
  expect(await proc.exited).toBe(0);
});

test("DISC-6: a verified live session retry retains epoch, a different live PID cannot steal it", async () => {
  const rec = { ...registration, startedAt: getProcessInfo(process.pid)!.startedAt, session: "active", hook: true };
  const first = (await api("join", rec)).data;
  expect((await api("join", rec)).data.epoch).toBe(first.epoch);
  const other = await api("join", { ...rec, pid: process.ppid, startedAt: getProcessInfo(process.ppid)!.startedAt });
  expect(other.data.seat).not.toBe(first.seat);
  expect(peers.db.getSeat(first.seat)?.pid).toBe(process.pid);
});

test("DISC-8: moving a registration detaches the old process and session", async () => {
  const rec = { startedAt: getProcessInfo(process.pid)!.startedAt, session: "moved" };
  await register(rec);
  await register({ seat: "new@lab", pids: [process.pid], startedAt: rec.startedAt });
  expect(peers.db.getSeat("new@lab")?.session).toBe("moved");
  const old = peers.db.getSeat(addr)!;
  expect([old.pid, old.session, old.startedAt]).toEqual([undefined, undefined, undefined]);
});

test("REG-8: joinedAt increases across leave and restart even with a slow clock", async () => {
  await register();
  const future = "2099-01-01T00:00:00.000Z";
  peers.db.prep("UPDATE seats SET joined_at=? WHERE seat=?").run(future, addr);
  const second = (await register()).data;
  await api("leave", { seat: addr, epoch: second.epoch });
  hub.stop();
  await start();
  expect(Date.parse((await register()).data.row.joinedAt)).toBeGreaterThan(Date.parse(second.row.joinedAt));
});

test("ADDR-8/PEER-11: failed leave preserves unread and sends no premature tombstone", async () => {
  await register();
  await sendLocal();
  const p = stream();
  p.ack();
  await turn();
  peers.db.prep("CREATE TEMP TRIGGER fail BEFORE DELETE ON seats BEGIN SELECT RAISE(ABORT,'rollback'); END").run();
  expect((await api("leave", auth)).status).toBe(500);
  expect(peers.db.countUnreadForSeat(addr)).toBe(1);
  expect(p.sent.some(f => f.row?.deleted)).toBeFalse();
  peers.db.prep("DROP TRIGGER fail").run();
  await api("leave", auth);
  await turn();
  expect(p.sent.filter(f => f.row?.deleted).map(f => f.row)).toEqual([{ seat: addr, ownerHub: peers.hubId, epoch: 1, deleted: true }]);
});

test("ADDR-8: later registration cannot advance a dropped receipt", async () => {
  await register();
  const id = (await sendLocal()).data.messageId;
  await api("leave", auth);
  await register();
  await api("receipt", { seat: addr, epoch: 2, messageIds: [id], event: "read" });
  expect(peers.db.getReceipts(id)[0].readAt).toBeNull();
});

test("RATE-4: rollback consumes no slot and activity evicts expired keys", async () => {
  await register();
  const h = hub as any;
  h.rateLimit = 1;
  h.rateWindow.set("old@lab", [Date.now()-61000]);
  peers.db.prep("CREATE TEMP TRIGGER fail BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'rollback'); END").run();
  expect((await sendLocal()).status).toBe(500);
  peers.db.prep("DROP TRIGGER fail").run();
  expect((await sendLocal()).status).toBe(200);
  expect(h.rateWindow.has("old@lab")).toBeFalse();
  expect((await sendLocal()).status).toBe(429);
});

test("RCPT-3: peer delivery to a dead process waits for rejoin", async () => {
  const child = Bun.spawn([process.execPath, "-e", ""]);
  await child.exited;
  await register({ pid: child.pid });
  const p = stream(), m = message(addr);
  p.ack();
  p.send("message", { n: 1, fromHubId: remote, message: m });
  expect(peers.db.getReceipts(m.messageId)[0].deliveredAt).toBeNull();
  await register();
  expect(peers.db.getReceipts(m.messageId)[0].deliveredAt).toBeTruthy();
});

test("PEER-4: revocation during first snapshot survives restart without an alias", async () => {
  const first = stream();
  peers.unlink({ host: remote });
  expect(first.conn.closed).toBeTrue();
  hub.stop();
  await start();
  expect(stream().sent[0].code).toBe("unlinked");
  expect(await peers.linkHost({ host: remote })).toMatchObject({ dial: false, peerId: remote });
});

test("HTTP-19: oversized multibyte topic fails with 413", async () => {
  await register();
  expect((await api("topic", { ...auth, group: "@lab", topic: "é".repeat(2049) })).status).toBe(413);
});

test("HTTP-11: read confirmation of 6800 printed IDs fits the request limit", async () => {
  await register();
  peers.db.tx(() => {
    for (let n = 0; n < 6800; n++) {
      const m = message(addr);
      peers.db.upsertReceiptSent(m.messageId, addr, peers.db.insertMessage(m), now);
    }
  });
  const reader = Bun.spawn([process.execPath, cli, "unread", "--as", addr], { stdout: "ignore", env: { ...process.env, TALKYAI_HOME: home } });
  expect(await reader.exited).toBe(0);
  expect(peers.db.countUnreadForSeat(addr)).toBe(0);
}, 15000);

test("WAKE-4: rejoin, offer and confirmation never materialize a backlog suffix", async () => {
  await register();
  await sendLocal("first");
  await sendLocal("x".repeat(9000));
  const tail = await sendLocal("last");
  const db = peers.db as any, convert = db.rowToMsg;
  let loads = 0;
  db.rowToMsg = (r: any) => { if (r.message_id === tail.data.messageId) loads++; return convert(r); };
  await register({ cliVersion: "2.1.348" });
  const r = await prompt("PostToolUse");
  expect(await r.text()).toContain("first");
  await api(`hook/shown?pid=${process.pid}&cli=claude&epoch=2&through=${r.headers.get("Talky-Through")}&offer=${r.headers.get("Talky-Offer")}`, {});
  expect(peers.db.countUnreadForSeat(addr)).toBe(2);
  expect(loads).toBe(0);
});

test("HTTP-26: stop buffering when an observer never drains", () => {
  const h = hub as any;
  const response = h.eventStream("", new AbortController().signal);
  for (let i=0; i<2000; i++) h.emitEvent(addr, { payload: "x".repeat(1024) });
  expect(h.eventSubs.size).toBe(0);
  void response.body.cancel();
});

test("PEER-8/9: staging and reset avoid JS snapshot and full outbox arrays", async () => {
  const p = stream();
  p.send("row", { row: row() });
  p.send("topic", { group: "@lab", topic: "pending", hubId: remote, updatedAt: now });
  const staged = () => peers.db.prep("SELECT COUNT(*) FROM temp.snapshot WHERE conn=?").values(p.conn.id);
  expect(staged()).toEqual([[2]]);
  expect(peers.db.getSeat("pat@lab")).toBeNull();
  expect(peers.db.prep("PRAGMA temp_store").values()).toEqual([[1]]);
  p.ack();
  expect(staged()).toEqual([[0]]);
  expect(peers.db.getSeat("pat@lab")?.ownerHub).toBe(remote);
  peers.close(p.conn, "eof");
  const ids = Array.from({ length: 80 }, () => uuidv7());
  for (const messageId of ids) peers.enqueue(remote, { v: 0, type: "recipients", messageId, seats: [] });
  const prep = peers.db.prep;
  peers.db.prep = (sql: string) => {
    if (/SELECT frame FROM peer_outbox WHERE peer_id=\? ORDER BY n$/i.test(sql)) throw new Error("unbounded outbox query");
    return prep(sql);
  };
  stream(crypto.randomUUID(), "0").ack();
  expect(peers.links().links[0].pendingCount).toBe(80);
  const queued = prep("SELECT json_extract(frame, '$.messageId') FROM peer_outbox WHERE peer_id=? ORDER BY n");
  expect(queued.values(remote).flat()).toEqual(ids);
});

test("PEER-14: coalesce link timestamp writes without delaying numbered progress", async () => {
  const p = stream();
  p.ack();
  await turn();
  peers.db.prep("CREATE TEMP TABLE touches (at TEXT)").run();
  peers.db.prep("CREATE TEMP TRIGGER count_touch AFTER UPDATE OF last_frame_at ON links BEGIN INSERT INTO touches VALUES (NEW.last_frame_at); END").run();
  for (let n=1; n<=10; n++) p.send("unknown", { n });
  await turn();
  expect(peers.inAck(remote)).toBe(10);
  expect(peers.db.prep("SELECT * FROM touches").values().length).toBeLessThanOrEqual(1);
});

test("HTTP-21: indexed process, delivery and read prefix lookups avoid temporary sorting", () => {
  const plan = (sql: string) => JSON.stringify(peers.db.prep("EXPLAIN QUERY PLAN "+sql).values());
  expect(plan("SELECT seat FROM seats WHERE pid=1 AND started_at='x'")).toContain("SEARCH");
  expect(plan("SELECT seat FROM receipts WHERE message_id='x' AND hub_id='y' AND inbox='z'")).toContain("inbox=?");
  expect(plan("SELECT seq FROM receipts WHERE inbox='x' AND dropped=0 ORDER BY seq DESC LIMIT 1")).not.toContain("TEMP B-TREE");
});

test("PEER-4: unlink by ID disables an unpinned dial host before its first sentinel", () => {
  const host = "remote.example";
  peers.db.prep("INSERT INTO links(host,cmd_json) VALUES (?,?)").run(host, JSON.stringify(["ssh","-o","BatchMode=yes","--",host,"talky","peer"]));
  const conn = peers.connFor(crypto.randomUUID(), "dial", host);
  conn.send = async () => {};
  peers.ingest(conn, JSON.stringify({ v: 0, type: "hello", protocol: 0, hubId: remote, hubName: "other", numberingEpoch: "0" }));
  peers.unlink({ host: remote });
  expect(peers.linkRow(host).active).toBe(0);
  expect(peers.timerCount()).toBe(0);
  expect(stream().sent[0].code).toBe("unlinked");
});

test("WAKE-4: unsupported hook wait event cannot charge notifications or expose a body", async () => {
  await register({ cliVersion: "2.1.348" });
  const id = (await sendLocal()).data.messageId;
  const r = await api(`wait?seat=${addr}&epoch=1&mode=hold&hook=PreInvocation&pid=${process.pid}&cli=claude`);
  expect(r.status).toBe(204);
  expect(peers.db.getReceipts(id)[0].notifiedCount).toBe(0);
});

test("DISC-6: matching session without current start evidence cannot reclaim a dead derived name", async () => {
  const rec = { ...registration, hook: true, session: "prior" };
  const first = await api("join", { ...rec, pid: 4194303, startedAt: now });
  const second = await api("join", rec);
  expect(second.data.seat).not.toBe(first.data.seat);
});

test("DISC-9/WAKE-8: Stop hook never blocks a turn for a join line or notice alone", async () => {
  const joined = await api("join", { ...registration, cli: "claude", cliVersion: "2.1.348", startedAt: getProcessInfo(process.pid)!.startedAt, hook: true });
  expect(joined.status).toBe(200);
  const stopJoin = await prompt("Stop");
  expect(stopJoin.status).toBe(204);
  expect(stopJoin.headers.has("Talky-Hold")).toBeFalse();
  // Join line is still delivered non-blockingly on the next entering hook.
  const entered = await prompt("UserPromptSubmit");
  expect(entered.status).toBe(200);
  expect((await entered.json() as any).hookSpecificOutput.additionalContext).toContain(`talky: joined as ${joined.data.seat}`);
  // A notice alone must not block Stop either, but still shows on entering hooks.
  const note = await api("send", { seat: joined.data.seat, epoch: joined.data.epoch, to: joined.data.seat, kind: "notice", text: "fyi only" });
  expect(note.status).toBe(200);
  expect((await prompt("Stop")).status).toBe(204);
  const postTool = await prompt("PostToolUse");
  expect(postTool.status).toBe(200);
  expect((await postTool.json() as any).hookSpecificOutput.additionalContext).toContain("fyi only");
});
