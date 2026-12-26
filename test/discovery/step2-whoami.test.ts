import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getParentChain } from "../../src/shared/proc.ts";
import { TalkyHub } from "../../src/delivery/hub.ts";

const DEAD_PID = 4194303;

describe("M2 Step 2: HTTP-25, DISC-10", () => {
  let home: string;
  let sock: string;
  let hub: TalkyHub;

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-m2-s2-"));
    process.env.TALKYAI_HOME = home;
    sock = path.join(home, "hub.sock");
    hub = new TalkyHub();
    await hub.start();
  });

  afterAll(() => {
    hub.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  test("HTTP-25: whoami picks nearest live parent pid, skips offline, 404 when none", async () => {
    const machine = os.hostname();
    await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seat: "outer@m2",
        cli: "claude",
        machine,
        pid: process.ppid,
        cwd: process.cwd(),
        joinedAt: new Date().toISOString(),
      }),
    });
    await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seat: "inner@m2",
        cli: "grok",
        machine,
        pid: process.pid,
        cwd: process.cwd(),
        joinedAt: new Date().toISOString(),
      }),
    });
    await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seat: "dead@m2",
        cli: "claude",
        machine,
        pid: DEAD_PID,
        cwd: process.cwd(),
        joinedAt: new Date().toISOString(),
      }),
    });

    // Nearest parent first -> inner@m2 wins over outer@m2
    const r1 = await fetch(`http://localhost/v0/whoami?pids=${process.pid},${process.ppid}`, {
      unix: sock,
    });
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as { seat: string; epoch: number };
    expect(b1.seat).toBe("inner@m2");
    expect(b1.epoch).toBe(1);

    // Dead PID is skipped, falls through to live parent
    const r2 = await fetch(`http://localhost/v0/whoami?pids=${DEAD_PID},${process.ppid}`, {
      unix: sock,
    });
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as { seat: string; epoch: number };
    expect(b2.seat).toBe("outer@m2");

    // No live match -> 404 unknown_address
    const r3 = await fetch(`http://localhost/v0/whoami?pids=${DEAD_PID}`, { unix: sock });
    expect(r3.status).toBe(404);
    const b3 = (await r3.json()) as { error: { code: string } };
    expect(b3.error.code).toBe("unknown_address");
  });

  test("DISC-10: CLI resolves seat via HTTP-25 parent chain without --as or TALKY_SEAT", async () => {
    const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
    const env = { ...process.env, TALKYAI_HOME: home };
    delete env.TALKY_SEAT;
    delete env.TALKYAI_SEAT;

    // Join a seat with process.pid (the test runner), then run `unread` inside a subshell
    const joinRes = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seat: "subshell@m2",
        cli: "claude",
        machine: os.hostname(),
        pid: process.pid,
        cwd: process.cwd(),
        joinedAt: new Date().toISOString(),
      }),
    });
    expect(joinRes.status).toBe(200);

    const proc = Bun.spawn(["sh", "-c", `bun "${cliPath}" unread`], {
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    expect(await proc.exited).toBe(0);

    const whoamiProc = Bun.spawn(["sh", "-c", `bun "${cliPath}" whoami`], {
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    const whoamiOut = (await new Response(whoamiProc.stdout).text()).trim();
    expect(await whoamiProc.exited).toBe(0);
    expect(whoamiOut).toBe("inner@m2");
  });

  test("HTTP-25: getParentChain keeps first unreadable parent pid from readable child's ppid", () => {
    const chain = getParentChain(100, 64, (pid) =>
      pid === 100 ? { pid: 100, ppid: 79194, exe: "/bin/zsh" } : null,
    );
    expect(chain.map((c) => c.pid)).toEqual([100, 79194]);
  });
});

describe("unjoined session hint", () => {
  let home = "";
  let sock = "";
  let dbPath = "";
  let hub: TalkyHub | undefined;
  let prevHome: string | undefined;
  const cli = path.resolve(import.meta.dir, "../../src/cli.ts");
  const hint = "unknown_address: No live seat found for this session. Run 'talky join <name@group>' in this session.";

  beforeAll(async () => {
    prevHome = process.env.TALKYAI_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-unjoined-"));
    process.env.TALKYAI_HOME = home;
    sock = path.join(home, "hub.sock");
    dbPath = path.join(home, "hub.db");
    hub = new TalkyHub();
    await hub.start();
  });

  afterAll(() => {
    hub?.stop();
    if (home) fs.rmSync(home, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.TALKYAI_HOME;
    else process.env.TALKYAI_HOME = prevHome;
  });

  const childEnv = () => {
    const env = { ...process.env, TALKYAI_HOME: home };
    delete env.TALKY_SEAT;
    delete env.TALKYAI_SEAT;
    return env;
  };

  const runCli = async (args: string[]) => {
    const proc = Bun.spawn([process.execPath, "--no-env-file", cli, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: childEnv(),
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  };

  const counts = () => {
    const db = new Database(dbPath, { readonly: true });
    try {
      const seats = (db.prepare("SELECT COUNT(*) AS n FROM seats").get() as { n: number }).n;
      const messages = (db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;
      return { seats, messages };
    } finally {
      db.close();
    }
  };

  test("unjoined whoami and send exit 1 with the join hint and store nothing", async () => {
    const who = await runCli(["whoami"]);
    expect(who.code).toBe(1);
    expect(who.stdout).toBe("");
    expect(who.stderr.trim()).toBe(hint);
    expect(who.stderr.includes("--as")).toBe(false);
    expect(who.stderr.includes("TALKY_SEAT")).toBe(false);

    const sent = await runCli(["send", "bob@lab", "hi"]);
    expect(sent.code).toBe(1);
    expect(sent.stdout).toBe("");
    expect(sent.stderr.trim()).toBe(hint);
    expect(sent.stderr.includes("--as")).toBe(false);
    expect(sent.stderr.includes("TALKY_SEAT")).toBe(false);
    expect(counts()).toEqual({ seats: 0, messages: 0 });
  });

  test("raw GET /v0/whoami stays 404 unknown_address for parent pids", async () => {
    const res = await fetch(`http://localhost/v0/whoami?pids=${DEAD_PID}`, { unix: sock });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("unknown_address");
    expect(body.error.message).toBe("No live seat for parent pids");
  });

  test("unknown recipient from a joined seat does not show the join hint", async () => {
    const before = counts();
    const join = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seat: "local@lab",
        cli: "claude",
        machine: os.hostname(),
        pid: process.pid,
        cwd: process.cwd(),
        joinedAt: new Date().toISOString(),
      }),
    });
    expect(join.status).toBe(200);
    const sent = await runCli(["send", "missing@group", "hi"]);
    expect(sent.code).toBe(1);
    expect(sent.stdout).toBe("");
    expect(sent.stderr.trim()).toBe("unknown_address: Unknown seat: missing@group");
    expect(sent.stderr.includes("No live seat found for this session")).toBe(false);
    expect(sent.stderr.includes("talky join")).toBe(false);
    expect(counts()).toEqual({ seats: before.seats + 1, messages: before.messages });
  });

  test("explicit join makes later whoami and send succeed", async () => {
    const before = counts();
    const script = `set -e; "${process.execPath}" --no-env-file "${cli}" join alice@lab --cli claude --pid $$; "${process.execPath}" --no-env-file "${cli}" whoami; "${process.execPath}" --no-env-file "${cli}" send alice@lab hi`;
    const proc = Bun.spawn(["sh", "-c", script], { stdout: "pipe", stderr: "pipe", env: childEnv() });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(0);
    expect(stderr.includes("No live seat found for this session")).toBe(false);
    const lines = stdout.trim().split("\n");
    expect(lines[0]?.startsWith("alice@lab  epoch=")).toBe(true);
    expect(lines).toContain("alice@lab");
    expect(lines.some((line) => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(line))).toBe(true);
    expect(counts().messages).toBe(before.messages + 1);
  });
});
