import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

describe("DISC-28 minimal hook", () => {
  const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
  const talkyBin = path.resolve(import.meta.dir, "../../hooks/talky");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-min-hook-"));
  const sock = path.join(home, "hub.sock");
  const baseEnv = { ...process.env, HOME: home, TALKYAI_HOME: home, TALKY_SEAT: "", TALKYAI_SEAT: "", TALKY_OFF: "" };

  const run = async (args: string[], env: Record<string, string> = {}) => {
    const proc = Bun.spawn(["bun", cliPath, ...args], { stdout: "pipe", stderr: "pipe", env: { ...baseEnv, ...env } });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, code };
  };
  const who = async (seat: string) => (await (await fetch(`http://localhost/v0/who?seat=${encodeURIComponent(seat)}`, { unix: sock })).json()) as { seats: Array<{ state: string }> };
  const receipts = async (id: string) => (await (await fetch(`http://localhost/v0/receipts/${id}`, { unix: sock })).json()) as { receipts: Array<{ seat: string; readAt: string | null }> };

  afterAll(async () => {
    try {
      const pid = Number(fs.readFileSync(path.join(home, "hub.lock", "pid"), "utf8").trim());
      if (pid > 0) process.kill(pid, "SIGTERM");
    } catch { /* hub was not started */ }
    await Bun.sleep(50);
    fs.rmSync(home, { recursive: true, force: true });
  });

  test("TALKY_OFF=1 and a bad event or cli return 0 and do not start a hub", async () => {
    const off = await run(["hook", "SessionStart", "--cli", "claude"], { TALKY_OFF: "1", TALKY_SEAT: "off@lab" });
    expect(off.code).toBe(0);
    expect(fs.existsSync(sock)).toBe(false);
    expect((await run(["hook", "bad-event", "--cli", "claude"])).code).toBe(0);
    expect((await run(["hook", "Stop", "--cli", "bad cli"])).code).toBe(0);
    expect(fs.existsSync(sock)).toBe(false);
  });

  test("SessionStart joins and starts the hub", async () => {
    const joined = await run(["hook", "SessionStart", "--cli", "claude"], { TALKY_SEAT: "recv@lab" });
    expect(joined.code).toBe(0);
    expect(joined.stdout).toContain("recv@lab");
    expect(fs.existsSync(sock)).toBe(true);
  });

  test("UserPromptSubmit and Stop deliver unread text and mark it read", async () => {
    expect((await run(["join", "send@lab", "--cli", "claude", "--pid", String(process.ppid)])).code).toBe(0);
    expect((await run(["join", "claude@lab", "--cli", "claude", "--cli-version", "2.1.348", "--pid", String(process.pid)])).code).toBe(0);

    const sent = await run(["send", "--as", "send@lab", "claude@lab", "prompt-ping"]);
    expect(sent.code).toBe(0);
    const promptProc = Bun.spawn([talkyBin, "hook", "UserPromptSubmit", "--cli", "claude", "--bun", process.execPath], {
      stdout: "pipe", stderr: "pipe", env: { ...baseEnv, TALKY_SEAT: "claude@lab" },
    });
    const [promptOut, promptErr, promptCode] = await Promise.all([
      new Response(promptProc.stdout).text(), new Response(promptProc.stderr).text(), promptProc.exited,
    ]);
    expect(promptCode).toBe(0);
    expect(promptErr).toBe("");
    expect(promptOut).toContain("prompt-ping");
    expect((await receipts(sent.stdout.trim().split("\n")[0]!)).receipts.find((r) => r.seat === "claude@lab")?.readAt).toBeTruthy();

    const sentStop = await run(["send", "--as", "send@lab", "claude@lab", "stop-ping"]);
    expect(sentStop.code).toBe(0);
    const stop = Bun.spawn([talkyBin, "hook", "Stop", "--cli", "claude", "--bun", process.execPath], {
      stdout: "pipe", stderr: "pipe", env: { ...baseEnv, TALKY_SEAT: "claude@lab" },
    });
    const [stopOut, stopErr, stopCode] = await Promise.all([new Response(stop.stdout).text(), new Response(stop.stderr).text(), stop.exited]);
    expect(stopCode).toBe(0);
    expect(stopErr).toBe("");
    expect(stopOut).toContain("stop-ping");
    expect((await receipts(sentStop.stdout.trim().split("\n")[0]!)).receipts.find((r) => r.seat === "claude@lab")?.readAt).toBeTruthy();

    expect((await run(["hook", "Notification", "--cli", "claude"], { TALKY_SEAT: "claude@lab" })).code).toBe(0);
    expect((await who("claude@lab")).seats[0]?.state).toBe("blocked");
  });

  test("Stop --hold stays up until a later message wakes it", async () => {
    const proc = Bun.spawn(["bun", cliPath, "hook", "Stop", "--cli", "claude", "--hold"], {
      stdout: "pipe", stderr: "pipe",
      env: { ...baseEnv, TALKY_SEAT: "claude@lab", TALKY_HOLD_TIMEOUT: "4" },
    });
    await Bun.sleep(400);
    expect(proc.exitCode).toBeNull();
    expect((await run(["send", "--as", "send@lab", "claude@lab", "hold-ping"])).code).toBe(0);
    expect(await proc.exited).toBe(0);
    expect(await new Response(proc.stdout).text()).toContain("hold-ping");
  }, 15_000);

  test("SessionEnd marks the seat offline", async () => {
    expect((await run(["hook", "SessionEnd", "--cli", "claude"], { TALKY_SEAT: "claude@lab" })).code).toBe(0);
    expect((await who("claude@lab")).seats[0]?.state).toBe("offline");
  });

  test("installed SessionStart and Stop --cli auto --listen return 0 for non-Claude and wake a Claude listener", async () => {
    const installHome = fs.mkdtempSync(path.join(os.tmpdir(), "talky-hook-shape-"));
    let listener: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const inst = Bun.spawn(["bun", cliPath, "install", "claude", "--scope", "home"], {
        stdout: "pipe", stderr: "pipe",
        env: { ...process.env, HOME: installHome, TALKYAI_HOME: path.join(installHome, ".talkyai") },
      });
      expect(await inst.exited).toBe(0);
      const settings = JSON.parse(fs.readFileSync(path.join(installHome, ".claude", "settings.json"), "utf8")) as {
        hooks: {
          SessionStart: Array<{ hooks: Array<{ command: string; asyncRewake?: boolean }> }>;
          Stop: Array<{ hooks: Array<{ command: string; asyncRewake?: boolean }> }>;
        };
      };
      const startCmd = settings.hooks.SessionStart[0]?.hooks[0]?.command || "";
      const stopListenHook = settings.hooks.Stop.flatMap((group) => group.hooks).find((hook) => hook.command.includes("hook Stop --cli auto --listen"));
      expect(startCmd).toBe(`"${talkyBin}" hook SessionStart --cli auto --listen --bun "${process.execPath}"`);
      expect(settings.hooks.SessionStart[0]?.hooks[0]?.asyncRewake).toBe(true);
      expect(stopListenHook?.command).toBe(`"${talkyBin}" hook Stop --cli auto --listen --bun "${process.execPath}"`);
      expect(stopListenHook?.asyncRewake).toBe(true);

      const reparented = async (command: string, env: NodeJS.ProcessEnv) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "talky-reparent-"));
        const outFile = path.join(dir, "out");
        const errFile = path.join(dir, "err");
        const codeFile = path.join(dir, "code");
        const py = path.join(dir, "reparent.py");
        fs.writeFileSync(py, `import os, signal, sys, time
outf, errf, codef, command = sys.argv[1:]
a = os.fork()
if a == 0:
    os.setsid()
    b = os.fork()
    if b != 0:
        os._exit(0)
    time.sleep(0.2)
    ppid = os.getppid()
    c = os.fork()
    if c == 0:
        os.setpgid(0, 0)
        out = os.open(outf, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
        err = os.open(errf, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
        os.dup2(out, 1)
        os.dup2(err, 2)
        dev = os.open("/dev/null", os.O_RDONLY)
        os.dup2(dev, 0)
        os.execv("/bin/sh", ["sh", "-c", command])
        os._exit(127)
    try:
        os.setpgid(c, c)
    except OSError:
        pass
    deadline = time.time() + 4
    rc = 124
    while time.time() < deadline:
        w, status = os.waitpid(c, os.WNOHANG)
        if w == c:
            rc = os.waitstatus_to_exitcode(status)
            break
        time.sleep(0.05)
    else:
        try:
            os.killpg(c, signal.SIGTERM)
        except OSError:
            pass
        try:
            _, status = os.waitpid(c, 0)
            rc = os.waitstatus_to_exitcode(status)
        except ChildProcessError:
            pass
    open(codef, "w").write(f"ppid={ppid}\\nrc={rc}\\n")
    os._exit(0)
os.waitpid(a, 0)
for _ in range(80):
    if os.path.exists(codef):
        break
    time.sleep(0.05)
sys.exit(0 if os.path.exists(codef) else 1)
`);
        const startedAt = Date.now();
        const proc = Bun.spawn(["python3", py, outFile, errFile, codeFile, command], { stdout: "pipe", stderr: "pipe", env });
        const killer = setTimeout(() => proc.kill(), 5000);
        const code = await proc.exited;
        clearTimeout(killer);
        const elapsed = Date.now() - startedAt;
        const record = fs.existsSync(codeFile) ? fs.readFileSync(codeFile, "utf8") : "";
        const stdout = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : "";
        fs.rmSync(dir, { recursive: true, force: true });
        return { code, elapsed, record, stdout };
      };
      const nonClaude = { ...baseEnv, TALKY_SEAT: "auto@lab" };
      const started = await reparented(startCmd, nonClaude);
      expect(started.code).toBe(0);
      expect(started.record).toContain("ppid=1");
      expect(started.record).toContain("rc=0");
      expect(started.elapsed).toBeLessThan(5000);
      expect(started.stdout).toContain("auto@lab");

      const idle = await reparented(stopListenHook!.command, nonClaude);
      expect(idle.code).toBe(0);
      expect(idle.record).toContain("ppid=1");
      expect(idle.record).toContain("rc=0");
      expect(idle.elapsed).toBeLessThan(5000);

      expect((await run(["join", "mailer@lab", "--cli", "claude", "--pid", String(process.ppid)])).code).toBe(0);
      expect((await run(["join", "wake@lab", "--cli", "claude", "--cli-version", "2.1.348", "--pid", String(process.pid)])).code).toBe(0);
      listener = Bun.spawn(["sh", "-c", stopListenHook!.command], {
        stdout: "pipe", stderr: "pipe",
        env: { ...baseEnv, TALKY_SEAT: "wake@lab" },
      });
      await Bun.sleep(300);
      expect(listener.exitCode).toBeNull();
      expect((await run(["send", "--as", "mailer@lab", "wake@lab", "listen-wake"])).code).toBe(0);
      expect(await listener.exited).toBe(2);
      expect(await new Response(listener.stderr).text()).toContain("listen-wake");
    } finally {
      if (listener && listener.exitCode === null) listener.kill();
      fs.rmSync(installHome, { recursive: true, force: true });
    }
  }, 20_000);

  test("a failed stdout write does not mark unread messages read", async () => {
    expect((await run(["join", "pipesend@lab", "--cli", "claude", "--pid", String(process.ppid)])).code).toBe(0);
    expect((await run(["join", "pipe@lab", "--cli", "claude", "--cli-version", "2.1.348", "--pid", String(process.pid)])).code).toBe(0);
    const sent = await run(["send", "--as", "pipesend@lab", "pipe@lab", "epipe-ping"]);
    expect(sent.code).toBe(0);
    const id = sent.stdout.trim().split("\n")[0]!;
    const proc = Bun.spawn(["/bin/sh", "-c", 'exec 1>&-; exec "$0" "$@"', talkyBin, "hook", "UserPromptSubmit", "--cli", "claude", "--bun", process.execPath], {
      stdout: "ignore", stderr: "pipe",
      env: { ...baseEnv, TALKY_SEAT: "pipe@lab" },
    });
    const stderr = await new Response(proc.stderr).text();
    expect(await proc.exited).toBe(0);
    expect(stderr).toBe("");
    const row = (await receipts(id)).receipts.find((r) => r.seat === "pipe@lab");
    expect(row).toBeTruthy();
    expect(row?.readAt ?? null).toBeNull();
  });

  test("a symlink to hooks/talky resolves the package root", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "talky-link-"));
    const link = path.join(dir, "talky");
    try {
      fs.symlinkSync(path.relative(dir, talkyBin), link);
      const direct = Bun.spawn([link, "--version"], { stdout: "pipe", stderr: "pipe" });
      const [directOut, directErr, directCode] = await Promise.all([new Response(direct.stdout).text(), new Response(direct.stderr).text(), direct.exited]);
      expect([directCode, directErr]).toEqual([0, ""]);
      expect(directOut.trim()).toMatch(/^talky /);
      const bare = Bun.spawn(["talky", "--version"], {
        stdout: "pipe", stderr: "pipe",
        env: { ...process.env, PATH: `${dir}:${process.env.PATH || ""}` },
      });
      const [bareOut, bareErr, bareCode] = await Promise.all([new Response(bare.stdout).text(), new Response(bare.stderr).text(), bare.exited]);
      expect([bareCode, bareErr]).toEqual([0, ""]);
      expect(bareOut.trim()).toMatch(/^talky /);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("legacy hooks/talky-hook.sh shim forwards to hooks/talky and exits 0 when hub is down", async () => {
    const shim = path.resolve(import.meta.dir, "../../hooks/talky-hook.sh");
    const downHome = fs.mkdtempSync(path.join(os.tmpdir(), "talky-shim-down-"));
    try {
      const down = Bun.spawn(["sh", shim, "", "auto", "UserPromptSubmit"], {
        stdout: "pipe", stderr: "pipe",
        env: { ...process.env, TALKYAI_HOME: downHome },
      });
      const [downOut, downErr, downCode] = await Promise.all([new Response(down.stdout).text(), new Response(down.stderr).text(), down.exited]);
      expect([downCode, downOut, downErr]).toEqual([0, "", ""]);
    } finally {
      fs.rmSync(downHome, { recursive: true, force: true });
    }

    expect((await run(["join", "shimsend@lab", "--cli", "claude", "--pid", String(process.ppid)])).code).toBe(0);
    expect((await run(["join", "shimrx@lab", "--cli", "claude", "--cli-version", "2.1.348", "--pid", String(process.pid)])).code).toBe(0);
    const sent = await run(["send", "--as", "shimsend@lab", "shimrx@lab", "shim-ping"]);
    expect(sent.code).toBe(0);
    const id = sent.stdout.trim().split("\n")[0]!;
    const hit = Bun.spawn(["sh", shim, "shimrx@lab", "claude", "PostToolUse"], {
      stdout: "pipe", stderr: "pipe",
      env: baseEnv,
    });
    const [out, err, code] = await Promise.all([new Response(hit.stdout).text(), new Response(hit.stderr).text(), hit.exited]);
    expect([code, err]).toEqual([0, ""]);
    expect(out).toContain("shim-ping");
    expect((await receipts(id)).receipts.find((r) => r.seat === "shimrx@lab")?.readAt).toBeTruthy();
  });
});
