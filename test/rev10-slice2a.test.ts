import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getSeatEpoch } from "../src/delivery/client.ts";
import { TalkyHub } from "../src/delivery/hub.ts";
import { formatMessageLine, isTimestamp, isValidUuidv7, uuidv7 } from "../src/shared/config.ts";
import { findNearestCliParent, getParentChain, getProcessInfo, recogniseCli } from "../src/shared/proc.ts";

let home: string;
let sock: string;
let hub: TalkyHub;
const cliPath = path.resolve(import.meta.dir, "../src/cli.ts");
const DEAD = 4194303;

async function api(method: string, p: string, body?: unknown) {
  const res = await fetch(`http://localhost${p}`, {
    method, unix: sock,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers, text };
}

async function join(seat: string, extra: Record<string, unknown> = {}) {
  const r = await api("POST", "/v0/join", {
    seat, cli: "claude", cliVersion: "2.1.348", pid: process.pid, cwd: home, joinedAt: new Date().toISOString(), ...extra,
  });
  expect(r.status).toBe(200);
  return r.body as { epoch: number; seat: string; row: { session?: string; pid?: number; startedAt?: string } };
}

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-rev10-"));
  process.env.TALKYAI_HOME = home;
  sock = path.join(home, "hub.sock");
  hub = new TalkyHub();
  await hub.start();
});

afterAll(() => {
  hub.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

test("MSG-7 quotes continuation lines and escapes controls without changing stored text", async () => {
  const raw = "line1\n\nline3\u001b\r\t";
  const line = formatMessageLine({ sentAt: "2026-01-01T00:00:00.000Z", from: "a@lab", to: "b@lab", messageId: "m", text: raw, kind: "message" });
  expect(line).toBe("[2026-01-01T00:00:00.000Z] a@lab -> b@lab (m): line1\n> \n> line3\\u001B\\u000D\t");
  const notice = formatMessageLine({ sentAt: "2026-01-01T00:00:00.000Z", from: "a@lab", to: "b@lab", messageId: "n", text: "hi\nthere", kind: "notice" });
  expect(notice.startsWith("[notice] ")).toBe(true);
  expect(notice).toContain("\n> there");
  const a = await join("aq@lab");
  const b = await join("bq@lab");
  const id = uuidv7();
  const sent = await api("POST", "/v0/send", { seat: "aq@lab", epoch: a.epoch, to: "bq@lab", text: raw, messageId: id });
  expect(sent.status).toBe(200);
  const unread = await api("GET", `/v0/unread?seat=bq%40lab&epoch=${b.epoch}`);
  expect(unread.body.messages[0].text).toBe(raw);
});

test("canonical UUID and timestamp rejects uppercase ids and other precisions", async () => {
  expect(isValidUuidv7(uuidv7())).toBe(true);
  expect(isValidUuidv7(uuidv7().toUpperCase())).toBe(false);
  expect(isTimestamp("2026-01-01T00:00:00.000Z")).toBe(true);
  expect(isTimestamp("2026-01-01T00:00:00Z")).toBe(false);
  expect(isTimestamp("2026-01-01T00:00:00.12Z")).toBe(false);
  expect(isTimestamp("2026-01-01T00:00:00.000+00:00")).toBe(false);
  const a = await join("au@lab");
  const upper = uuidv7().toUpperCase();
  const bad = await api("POST", "/v0/send", { seat: "au@lab", epoch: a.epoch, to: "au@lab", text: "x", messageId: upper });
  expect(bad.status).toBe(400);
  expect(bad.body.error.code).toBe("bad_request");
  const id = uuidv7();
  expect((await api("POST", "/v0/send", { seat: "au@lab", epoch: a.epoch, to: "au@lab", text: "ok", messageId: id })).status).toBe(200);
  const coarse = await api("POST", "/v0/receipt", { seat: "au@lab", epoch: a.epoch, messageIds: [id], event: "read", at: "2026-01-01T00:00:00Z" });
  expect(coarse.status).toBe(400);
  const fine = await api("POST", "/v0/receipt", { seat: "au@lab", epoch: a.epoch, messageIds: [id], event: "read", at: "2026-01-01T00:00:00.000Z" });
  expect(fine.status).toBe(200);
});

test("wait timeout rejects empty non-numeric and non-positive values and clamps a short positive value", async () => {
  const a = await join("at@lab");
  for (const timeout of ["0", "-1", "", "abc", "NaN"]) {
    const r = await api("GET", `/v0/wait?seat=at%40lab&epoch=${a.epoch}&timeout=${encodeURIComponent(timeout)}`);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("bad_request");
  }
  const t0 = Date.now();
  const clamped = await api("GET", `/v0/wait?seat=at%40lab&epoch=${a.epoch}&timeout=0.5`);
  expect(clamped.status).toBe(204);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
}, 5000);

test("sinceRead stops at the first unread receipt", async () => {
  const a = await join("as@lab");
  const b = await join("bs@lab");
  const ids = [uuidv7(), uuidv7(), uuidv7()];
  for (const id of ids) {
    expect((await api("POST", "/v0/send", { seat: "as@lab", epoch: a.epoch, to: "bs@lab", text: id, messageId: id })).status).toBe(200);
  }
  expect((await api("POST", "/v0/receipt", { seat: "bs@lab", epoch: b.epoch, messageIds: [ids[0], ids[2]], event: "read" })).status).toBe(200);
  const hist = await api("GET", `/v0/history?seat=bs%40lab&epoch=${b.epoch}&sinceRead=1`);
  expect(hist.body.messages.map((m: { messageId: string }) => m.messageId)).toEqual([ids[1], ids[2]]);
});

async function holdShell(command: string, env: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "talky-rev10-sh-"));
  const pidfile = path.join(dir, "pid");
  const go = path.join(dir, "go");
  const child = Bun.spawn(["/bin/sh", "-c", 'echo $$ > "$PIDFILE"\nwhile [ ! -f "$GO" ]; do sleep 0.02; done\n' + command + '\nstatus=$?\nexit $status'], {
    stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ...env, PIDFILE: pidfile, GO: go },
  });
  let pid = 0;
  for (let i = 0; i < 100 && !pid; i++) {
    if (fs.existsSync(pidfile)) {
      const n = Number(fs.readFileSync(pidfile, "utf8").trim());
      if (n > 1) pid = n;
    }
    if (!pid) await Bun.sleep(20);
  }
  return { pid, child, release: () => fs.writeFileSync(go, "1"), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("TALKY_SEAT is ignored after start and --as uses the real epoch", async () => {
  const held = await holdShell('"$BUN" --no-env-file "$CLI" whoami', {
    TALKYAI_HOME: home, TALKY_SEAT: "other@lab", TALKYAI_SEAT: "other@lab", BUN: process.execPath, CLI: cliPath,
  });
  expect(held.pid).toBeGreaterThan(1);
  const row = await join("env@lab", { pid: held.pid });
  held.release();
  const out = (await new Response(held.child.stdout).text()).trim();
  const err = await new Response(held.child.stderr).text();
  expect(await held.child.exited).toBe(0);
  expect(out).toBe("env@lab");
  expect(err).toBe("");
  expect(await getSeatEpoch("env@lab")).toBe(row.epoch);
  await expect(getSeatEpoch("missing@lab")).rejects.toThrow(/unknown_address/);
  const named = Bun.spawn([process.execPath, "--no-env-file", cliPath, "whoami", "--as", "missing@lab"], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, TALKYAI_HOME: home },
  });
  expect((await new Response(named.stdout).text()).trim()).toBe("");
  expect(await new Response(named.stderr).text()).toContain("unknown_address");
  expect(await named.exited).toBe(1);
  held.cleanup();
});

test("whoami and hooks stop at the first recognised CLI and still walk an interpreter", async () => {
  const chain = getParentChain(process.pid);
  const at = chain.findIndex((info) => recogniseCli(info.exe));
  const found = findNearestCliParent(process.pid);
  if (at >= 0) expect(found.pids).toEqual(chain.slice(0, at + 1).map((info) => info.pid));
  else expect(found.cli).toBeUndefined();
  const here = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  try {
    await join("here@lab", { pid: here.pid, cli: "vibe" });
    const self = await api("GET", `/v0/whoami?pids=${here.pid}`);
    expect(self.body.seat).toBe("here@lab");
  } finally { here.kill(); }
  if (at >= 0 && at + 1 < chain.length) {
    const boundary = chain[at].pid;
    const beyond = chain[at + 1].pid;
    await join("past@lab", { pid: beyond, cli: "claude" });
    const stopped = await api("GET", `/v0/whoami?pids=${boundary},${beyond}`);
    expect(stopped.status).toBe(404);
    expect(stopped.body.error.message).toBe("No live seat for parent pids");
    const hook = await api("POST", `/v0/hook?pid=${boundary}&cli=claude&event=Stop`);
    expect(hook.status).toBe(204);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "talky-rev10-walk-"));
  const outerFile = path.join(dir, "outer");
  const innerFile = path.join(dir, "inner");
  const ready = path.join(dir, "ready");
  const script = path.join(dir, "walk.sh");
  fs.writeFileSync(script, `#!/bin/sh\necho $$ > '${outerFile}'\nsh -c 'echo $$ > "${innerFile}"; touch "${ready}"; sleep 30' &\nwait\n`);
  const walker = Bun.spawn(["/bin/sh", script], { stdout: "ignore", stderr: "ignore" });
  let outer = 0, inner = 0;
  try {
    for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await Bun.sleep(20);
    expect(fs.existsSync(ready)).toBe(true);
    outer = Number(fs.readFileSync(outerFile, "utf8").trim());
    inner = Number(fs.readFileSync(innerFile, "utf8").trim());
    expect(outer).toBeGreaterThan(1);
    expect(inner).toBeGreaterThan(1);
    expect(recogniseCli(getProcessInfo(inner)?.exe || "")).toBeNull();
    await join("walk@lab", { pid: outer, cli: "vibe" });
    const walked = await api("GET", `/v0/whoami?pids=${inner},${outer}`);
    expect(walked.body.seat).toBe("walk@lab");
  } finally {
    for (const pid of [inner, outer]) if (pid > 1) try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
    walker.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a session id alone does not resume or end a newer process", async () => {
  const cwd = "/tmp/rev10sess";
  const first = await api("POST", "/v0/join", {
    hook: true, cli: "claude", pid: DEAD, session: "sess-old", cwd, startedAt: "2020-01-01T00:00:00.000Z", joinedAt: new Date().toISOString(),
  });
  expect(first.status).toBe(200);
  const seat = first.body.seat as string;
  const blocked = await api("POST", "/v0/join", {
    hook: true, cli: "claude", pid: process.pid, session: "sess-old", cwd: "/tmp/rev10other", joinedAt: new Date().toISOString(),
  });
  expect(blocked.status).toBe(200);
  expect(blocked.body.seat).not.toBe(seat);
  const dup = new Database(path.join(home, "hub.db"));
  dup.prepare("UPDATE seats SET session = NULL WHERE seat = ?").run(blocked.body.seat);
  dup.close();
  const started = getProcessInfo(process.pid)?.startedAt || "2026-06-01T00:00:00.000Z";
  const resumed = await api("POST", "/v0/join", {
    hook: true, cli: "claude", pid: process.pid, session: "sess-old", cwd, startedAt: started, joinedAt: new Date().toISOString(),
  });
  expect(resumed.status).toBe(200);
  expect(resumed.body.seat).toBe(seat);
  const stale = await api("POST", `/v0/hook?seat=${encodeURIComponent(seat)}&pid=${DEAD}&session=sess-old&cli=claude&event=SessionEnd`);
  expect(stale.status).toBe(204);
  const onlySession = await api("POST", `/v0/hook?session=sess-old&cli=claude&event=SessionEnd`);
  expect(onlySession.status).toBe(204);
  const who = await api("GET", `/v0/who?seat=${encodeURIComponent(seat)}`);
  expect(who.body.seats[0].state).not.toBe("offline");
  const end = await api("POST", `/v0/hook?seat=${encodeURIComponent(seat)}&pid=${process.pid}&cli=claude&event=SessionEnd`);
  expect(end.status).toBe(204);
  const after = await api("GET", `/v0/who?seat=${encodeURIComponent(seat)}`);
  expect(after.body.seats[0].state).toBe("offline");
});

test("agy PreInvocation is a fixed hint with no sender text and no offer", async () => {
  const a = await join("af@lab", { cli: "agy" });
  const b = await join("bf@lab", { cli: "agy" });
  const secret = "sender-secret-text";
  expect((await api("POST", "/v0/send", { seat: "af@lab", epoch: a.epoch, to: "bf@lab", text: secret, messageId: uuidv7() })).status).toBe(200);
  const hook = await api("POST", `/v0/hook?seat=bf%40lab&pid=${process.pid}&cli=agy&event=PreInvocation`);
  expect(hook.status).toBe(200);
  expect(hook.headers.get("Talky-Offer")).toBeNull();
  expect(hook.text).not.toContain(secret);
  expect(hook.body.injectSteps[0].systemMessage.systemMessage).toBe("Run talky unread.");
  const unread = await api("GET", `/v0/unread?seat=bf%40lab&epoch=${b.epoch}`);
  expect(unread.body.messages).toHaveLength(1);
});

test("a fitting notice plus an oversized message yields a pointer that confirms nothing", async () => {
  const a = await join("ap@lab");
  const b = await join("bp@lab");
  const note = uuidv7();
  const hugeId = uuidv7();
  const huge = "H".repeat(20000);
  expect((await api("POST", "/v0/send", { seat: "ap@lab", epoch: a.epoch, to: "bp@lab", text: "small-note", messageId: note, kind: "notice" })).status).toBe(200);
  expect((await api("POST", "/v0/send", { seat: "ap@lab", epoch: a.epoch, to: "bp@lab", text: huge, messageId: hugeId })).status).toBe(200);
  const wait = await api("GET", `/v0/wait?seat=bp%40lab&epoch=${b.epoch}&mode=hold&timeout=2&hook=Stop&cli=claude&pid=${process.pid}`);
  expect(wait.status).toBe(200);
  expect(wait.headers.get("Talky-Offer")).toBeNull();
  expect(String(wait.body.output)).toContain("Run talky unread.");
  expect(String(wait.body.output)).not.toContain(huge);
  expect(String(wait.body.output)).not.toContain("small-note");
  const recs = await api("GET", `/v0/receipts/${hugeId}`);
  const hugeRcpt = recs.body.receipts.find((r: { seat: string }) => r.seat === "bp@lab");
  expect(hugeRcpt.notifiedCount).toBe(1);
  const noteRcpt = (await api("GET", `/v0/receipts/${note}`)).body.receipts.find((r: { seat: string }) => r.seat === "bp@lab");
  expect(noteRcpt.notifiedCount).toBe(0);
  expect(hugeRcpt.readAt ?? null).toBeNull();
  const shown = await api("POST", `/v0/hook/shown?seat=bp%40lab&pid=${process.pid}&cli=claude&through=1&epoch=${b.epoch}&offer=not-an-offer`);
  expect(shown.status).toBe(204);
  expect((await api("GET", `/v0/receipts/${hugeId}`)).body.receipts.find((r: { seat: string }) => r.seat === "bp@lab").readAt ?? null).toBeNull();
});

test("a wait skips a message once notifiedCount reaches 3 and a turn hook can still show it", async () => {
  const a = await join("ac@lab");
  const b = await join("bc@lab");
  const id = uuidv7();
  expect((await api("POST", "/v0/send", { seat: "ac@lab", epoch: a.epoch, to: "bc@lab", text: "third-cap", messageId: id })).status).toBe(200);
  const db = new Database(path.join(home, "hub.db"));
  db.prepare("UPDATE receipts SET notified_count = 3 WHERE message_id = ? AND seat = ?").run(id, "bc@lab");
  db.close();
  const skipped = await api("GET", `/v0/wait?seat=bc%40lab&epoch=${b.epoch}&mode=listener&timeout=1&hook=Stop&cli=claude&pid=${process.pid}`);
  expect(skipped.status).toBe(204);
  expect((await api("GET", `/v0/receipts/${id}`)).body.receipts.find((r: { seat: string }) => r.seat === "bc@lab").notifiedCount).toBe(3);
  const turn = await api("POST", `/v0/hook?seat=bc%40lab&pid=${process.pid}&cli=claude&event=Stop`);
  expect(turn.status).toBe(200);
  expect(turn.text).toContain("third-cap");
  expect(turn.headers.get("Talky-Offer")).toBeTruthy();
});

test("the 1001st owned member is group_full and a derived session stays unjoined", async () => {
  const db = new Database(path.join(home, "hub.db"));
  const ins = db.prepare(`INSERT INTO seats (seat, cli, machine, pid, cwd, joined_at, last_seen, epoch, groups_json, hooks_seen_json, wake, state, since, source, presence_n, via, owner_hub) VALUES (?, 'claude', ?, ?, '/tmp/cap', ?, ?, 1, '["@cap"]', '[]', 'none', 'offline', ?, 'none', 0, 'join', NULL)`);
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    for (let i = 0; i < 1000; i++) ins.run(`m${i}@cap`, os.hostname(), DEAD, now, now, now);
  });
  tx();
  db.close();
  const extra = await api("POST", "/v0/join", { seat: "extra@cap", cli: "claude", pid: process.pid, cwd: "/tmp/cap", joinedAt: now });
  expect(extra.status).toBe(409);
  expect(extra.body.error.code).toBe("group_full");
  const again = await api("POST", "/v0/join", { seat: "m0@cap", cli: "claude", pid: process.pid, cwd: "/tmp/cap", joinedAt: now });
  expect(again.status).toBe(200);
  const derived = await api("POST", "/v0/join", { hook: true, cli: "claude", pid: process.ppid, cwd: "/tmp/cap", joinedAt: now });
  expect(derived.status).toBe(409);
  expect(derived.body.error.code).toBe("group_full");
  const who = await api("GET", "/v0/who?seat=claude%40cap");
  expect(who.body.seats).toHaveLength(0);
});

test("an owned row past 262144 bytes is refused and the previous hooks stay", async () => {
  const row = await join("big@lab");
  let kept = 0;
  let refused = false;
  for (let i = 0; i < 80 && !refused; i++) {
    const event = `e${i}${"x".repeat(4000)}`;
    const r = await api("POST", `/v0/hook?seat=big%40lab&pid=${process.pid}&cli=claude&event=${encodeURIComponent(event)}`);
    if (r.status === 413) {
      expect(r.body.error.code).toBe("too_large");
      refused = true;
      break;
    }
    expect(r.status).toBe(204);
    kept++;
  }
  expect(refused).toBe(true);
  expect(kept).toBeGreaterThan(0);
  const who = await api("GET", `/v0/who?seat=big%40lab&epoch=${row.epoch}`);
  expect(who.body.seats[0].hooksSeen).toHaveLength(kept);
  expect(who.body.seats[0].seat).toBe("big@lab");
});
