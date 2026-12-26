import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TalkyHub } from "../../src/delivery/hub.ts";
import { findNearestCliParent, getProcessInfo, recogniseCli } from "../../src/shared/proc.ts";
import { shouldBlockListener } from "../../src/commands/wait.ts";

describe("M2 Step 1: REG-7, REG-17, REG-18, REG-19, HTTP-5", () => {
  let home: string;
  let sock: string;
  let hub: TalkyHub;

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-m2-s1-"));
    process.env.TALKYAI_HOME = home;
    sock = path.join(home, "hub.sock");
    hub = new TalkyHub();
    await hub.start();
  });

  afterAll(() => {
    hub.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  test("REG-7: recogniseCli and findNearestCliParent", () => {
    expect(recogniseCli("/usr/local/bin/claude")).toBe("claude");
    expect(recogniseCli("/home/user/.local/share/claude/versions/2.1.339")).toBe("claude");
    expect(recogniseCli("/opt/grok/bin/grok")).toBe("grok");
    expect(recogniseCli("/home/user/.grok/downloads/agent-host-2.0.15-macos-aarch64")).toBe("grok");
    expect(recogniseCli("/home/user/.grok/downloads/grok-1.0.104-linux-x86_64")).toBe("grok");
    expect(recogniseCli("/home/user/.grok/downloads/grok-1.0.92-linux-x86_64")).toBe("grok");
    expect(recogniseCli("/home/user/.local/share/claude/versionsX/2.1.339")).toBeNull();
    expect(recogniseCli("/home/user/.local/share/claude/versions/2.1.339/inner")).toBeNull();
    expect(recogniseCli("/home/user/.grok/downloads/agent-host")).toBeNull();
    expect(recogniseCli("/home/user/.grok/downloads/other-2.0.15")).toBeNull();
    expect(recogniseCli("/bin/zsh")).toBeNull();

    const p = findNearestCliParent(process.pid);
    expect(p.pids.length).toBeGreaterThanOrEqual(1);
    expect(p.startedAt).toBeTruthy();
  });

  test("DISC-14: process lookup and join never read or store secret arguments", async () => {
    const secret = "SECRET_ARG_NEVER_READ_9911";
    const child = Bun.spawn(["sleep", "5", `--token=${secret}`], { stdout: "pipe", stderr: "pipe" });
    try {
      const info = getProcessInfo(child.pid);
      expect(info).not.toBeNull();
      expect(JSON.stringify(info)).not.toContain(secret);

      const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
      const proc = Bun.spawn(
        ["bun", cliPath, "join", "secretcheck@m2", "--cli", "sh", "--pid", String(child.pid)],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, TALKYAI_HOME: home },
        },
      );
      const out = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      expect(out).not.toContain(secret);

      const whoRes = await fetch("http://localhost/v0/who?seat=secretcheck%40m2", { unix: sock });
      const whoText = await whoRes.text();
      expect(whoText).not.toContain(secret);
    } finally {
      child.kill();
      await child.exited;
    }
  });

  test("REG-17, REG-18, REG-19, HTTP-5: join stores via=join, session, and startedAt", async () => {
    const info = getProcessInfo(process.pid);
    const joinRes = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seat: "alice@m2",
        cli: "claude",
        machine: "test-host",
        pid: process.pid,
        cwd: process.cwd(),
        joinedAt: new Date().toISOString(),
        session: "sess-123",
        startedAt: info?.startedAt || "2026-12-09T00:00:00.000Z",
      }),
    });
    expect(joinRes.status).toBe(200);
    const data = (await joinRes.json()) as {
      row: { via: string; session?: string; startedAt?: string; pid: number };
      epoch: number;
    };
    expect(data.row.via).toBe("join");
    expect(data.row.session).toBe("sess-123");
    expect(data.row.startedAt).toBe(info?.startedAt || "2026-12-09T00:00:00.000Z");

    const whoRes = await fetch(`http://localhost/v0/who?seat=alice%40m2&epoch=${data.epoch}`, {
      unix: sock,
    });
    const whoData = (await whoRes.json()) as {
      seats: Array<{ seat: string; via: string; session?: string; startedAt?: string }>;
    };
    expect(whoData.seats[0]?.via).toBe("join");
    expect(whoData.seats[0]?.session).toBe("sess-123");
    expect(whoData.seats[0]?.startedAt).toBeTruthy();
  });

  test("REG-7, REG-19: talky join CLI populates startedAt and --session", async () => {
    const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
    const proc = Bun.spawn(
      ["bun", cliPath, "join", "bob@m2", "--cli", "grok", "--pid", String(process.pid), "--session", "sess-bob"],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, TALKYAI_HOME: home },
      },
    );
    expect(await proc.exited).toBe(0);

    const whoRes = await fetch("http://localhost/v0/who?seat=bob%40m2", { unix: sock });
    const whoData = (await whoRes.json()) as {
      seats: Array<{ seat: string; via: string; session?: string; startedAt?: string; pid: number }>;
    };
    const bob = whoData.seats[0];
    expect(bob?.via).toBe("join");
    expect(bob?.session).toBe("sess-bob");
    expect(bob?.startedAt).toBeTruthy();
    expect(bob?.pid).toBeGreaterThan(0);
  });

  test("WAKE-10: SessionStart listener blocks only under asyncRewake-capable CLI (claude), never grok", async () => {
    expect(shouldBlockListener("claude", true)).toBe(true);
    expect(shouldBlockListener("grok", true)).toBe(false);
    expect(shouldBlockListener("grok", false)).toBe(false);
    expect(shouldBlockListener("codex", true)).toBe(false);
    expect(shouldBlockListener(undefined, true)).toBe(false);
    expect(shouldBlockListener(undefined, false)).toBe(true);

    const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
    const env = { ...process.env, TALKYAI_HOME: home };
    const joined = Bun.spawn(
      ["bun", cliPath, "join", "grokwake@m2", "--cli", "grok", "--pid", String(process.pid)],
      { stdout: "pipe", stderr: "pipe", env },
    );
    expect(await joined.exited).toBe(0);
    const who = Bun.spawn(["bun", cliPath, "whoami"], { stdout: "pipe", stderr: "pipe", env });
    const whoText = new Response(who.stdout).text();
    expect(await who.exited).toBe(0);
    expect((await whoText).trim()).toBe("grokwake@m2");
    const runs = [
      ["wait", "--as", "grokwake@m2", "--mode", "listener", "--async-rewake", "--timeout", "30"],
      ["wait", "--mode", "listener", "--async-rewake", "--timeout", "30"],
    ];
    for (const args of runs) {
      const t0 = Date.now();
      const proc = Bun.spawn(["bun", cliPath, ...args], { stdout: "pipe", stderr: "pipe", env });
      expect(await proc.exited).toBe(0);
      expect(Date.now() - t0).toBeLessThan(2000);
    }
  });

  test("WAKE-10: hub allows at most one open listener per seat (second returns 204 immediately)", async () => {
    const j = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seat: "onewait@m2",
        cli: "claude",
        machine: os.hostname(),
        pid: process.pid,
        cwd: process.cwd(),
        joinedAt: new Date().toISOString(),
      }),
    });
    const { epoch } = (await j.json()) as { epoch: number };

    const first = fetch(`http://localhost/v0/wait?seat=onewait%40m2&epoch=${epoch}&mode=listener&timeout=5`, {
      unix: sock,
    });
    await Bun.sleep(50);

    const t0 = Date.now();
    const second = await fetch(`http://localhost/v0/wait?seat=onewait%40m2&epoch=${epoch}&mode=listener&timeout=5`, {
      unix: sock,
    });
    expect(second.status).toBe(204);
    expect(Date.now() - t0).toBeLessThan(1000);

    // Wake the first listener to clean up
    await fetch("http://localhost/v0/send", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messageId: "01930000-0000-7000-8000-000000000001",
        seat: "onewait@m2",
        epoch,
        to: "onewait@m2",
        text: "wake-first",
      }),
    });
    const firstRes = await first;
    expect(firstRes.status).toBe(200);
  });

  test("WAKE-10: wait --async-rewake writes wake message to stderr and exits 2 for claude seat", async () => {
    const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
    const j = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seat: "rewake@m2",
        cli: "claude",
        machine: os.hostname(),
        pid: process.pid,
        cwd: process.cwd(),
        joinedAt: new Date().toISOString(),
      }),
    });
    const { epoch } = (await j.json()) as { epoch: number };

    const waitProc = Bun.spawn(
      ["bun", cliPath, "wait", "--as", "rewake@m2", "--mode", "listener", "--async-rewake", "--timeout", "10"],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, TALKYAI_HOME: home } },
    );
    await Bun.sleep(100);
    await fetch("http://localhost/v0/send", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messageId: "01930000-0000-7000-8000-000000000002",
        seat: "rewake@m2",
        epoch,
        to: "rewake@m2",
        text: "wake-on-stderr",
      }),
    });
    const code = await waitProc.exited;
    const out = await new Response(waitProc.stdout).text();
    const err = await new Response(waitProc.stderr).text();
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err).toContain("wake-on-stderr");
  });

  test("WAKE-10: sequential SessionStart command extracts seat via awk and wakes on stderr with exit 2", async () => {
    const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
    const cmd = `SEAT=$(bun "${cliPath}" join --hook --cli claude --pid ${process.pid} --session sess-seq | awk '{print $1}') && [ -n "$SEAT" ] && bun "${cliPath}" wait --mode listener --as "$SEAT" --async-rewake --timeout 10`;
    const proc = Bun.spawn(["sh", "-c", cmd], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, TALKYAI_HOME: home },
    });
    let joinedSeat = "", joinedEpoch = 0;
    for (let i = 0; i < 40; i++) {
      await Bun.sleep(50);
      const who = (await (await fetch("http://localhost/v0/who", { unix: sock })).json()) as {
        seats: Array<{ seat: string; epoch: number; session?: string; wake?: string }>;
      };
      const row = who.seats.find((s) => s.session === "sess-seq");
      if (row && row.wake === "listener") {
        joinedSeat = row.seat;
        joinedEpoch = row.epoch;
        break;
      }
    }
    expect(joinedSeat).toBeTruthy();

    await fetch("http://localhost/v0/send", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messageId: "01930000-0000-7000-8000-000000000003",
        seat: joinedSeat,
        epoch: joinedEpoch,
        to: joinedSeat,
        text: "seq-wake-ok",
      }),
    });
    const code = await proc.exited;
    const err = await new Response(proc.stderr).text();
    expect(code).toBe(2);
    expect(err).toContain("seq-wake-ok");
  });

  test("WAKE-10: listener chunks long waits across slice boundaries and still wakes without spinning on duplicate 204", async () => {
    const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
    const joinRes = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seat: "sliced@m2", cli: "claude", pid: process.pid, cwd: "/tmp", joinedAt: new Date().toISOString() }),
    });
    const joined = (await joinRes.json()) as { epoch: number };

    const proc = Bun.spawn(
      ["bun", cliPath, "wait", "--mode", "listener", "--as", "sliced@m2", "--async-rewake", "--timeout", "4"],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, TALKYAI_HOME: home, TALKY_WAIT_SLICE_SEC: "1" } },
    );
    await Bun.sleep(150);

    // Second listener while first is open gets immediate 204 and exits promptly (no spin loop)
    const tDup = Date.now();
    const dup = Bun.spawn(
      ["bun", cliPath, "wait", "--mode", "listener", "--as", "sliced@m2", "--async-rewake", "--timeout", "4"],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, TALKYAI_HOME: home, TALKY_WAIT_SLICE_SEC: "1" } },
    );
    expect(await dup.exited).toBe(0);
    expect(Date.now() - tDup).toBeLessThan(1000);

    // Wait past the first 1 s slice boundary so the listener loops into slice 2, then send
    await Bun.sleep(1250);
    await fetch("http://localhost/v0/send", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messageId: "01930000-0000-7000-8000-000000000004",
        seat: "sliced@m2",
        epoch: joined.epoch,
        to: "sliced@m2",
        text: "slice-2-wake-ok",
      }),
    });
    expect(await proc.exited).toBe(2);
    expect(await new Response(proc.stderr).text()).toContain("slice-2-wake-ok");
  });
});
