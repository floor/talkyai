import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TalkyHub } from "../../src/delivery/hub.ts";
import { formatHookPayload, uuidv7 } from "../../src/shared/config.ts";

describe("agy and cursor-agent hook runtime", () => {
  let home: string;
  let sock: string;
  let hub: TalkyHub;
  const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
  const hookPath = path.resolve(import.meta.dir, "../../hooks/talky");

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-m2-s10-"));
    process.env.TALKYAI_HOME = home;
    sock = path.join(home, "hub.sock");
    hub = new TalkyHub();
    await hub.start();
  });

  afterAll(() => {
    hub.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function join(seat: string, cli: string): Promise<number> {
    const r = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seat,
        cli, cliVersion: cli === "agy" ? "1.5.32" : undefined,
        machine: os.hostname(),
        pid: process.pid,
        cwd: process.cwd(),
        joinedAt: new Date().toISOString(),
      }),
    });
    const text = await r.text();
    if (r.status !== 200) throw new Error(`join ${seat}: ${r.status} ${text}`);
    return (JSON.parse(text) as { epoch: number }).epoch;
  }

  async function send(from: string, epoch: number, to: string, text: string) {
    const r = await fetch("http://localhost/v0/send", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seat: from, epoch, to, text, messageId: uuidv7() }),
    });
    if (r.status !== 200) throw new Error(`send ${text}: ${r.status} ${await r.text()}`);
  }

  function hook(seat: string, cli: string, event: string) {
    return fetch(
      `http://localhost/v0/hook?seat=${encodeURIComponent(seat)}&pid=${process.pid}&cli=${encodeURIComponent(cli)}&event=${event}`,
      { method: "POST", unix: sock },
    );
  }

  async function holdWake(seat: string, cli: string, text: string, from: string, epoch: number): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "talky-hold-"));
    const pidfile = path.join(dir, "pid");
    const go = path.join(dir, "go");
    const proc = Bun.spawn(["/bin/sh", "-c", 'echo $$ > "$PIDFILE"\nwhile [ ! -f "$GO" ]; do sleep 0.02; done\n"$HOOK" hook Stop --cli "$CLI" --hold --bun "$BUN"\nstatus=$?\nexit $status'], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env, TALKYAI_HOME: home, TALKY_HOLD_TIMEOUT: "8", TALKY_SEAT: "ignored@lab",
        PIDFILE: pidfile, GO: go, HOOK: hookPath, CLI: cli, BUN: process.execPath,
      },
    });
    let shellPid = 0;
    for (let i = 0; i < 100 && !shellPid; i++) {
      if (fs.existsSync(pidfile)) {
        const n = Number(fs.readFileSync(pidfile, "utf8").trim());
        if (n > 1) shellPid = n;
      }
      if (!shellPid) await Bun.sleep(20);
    }
    expect(shellPid).toBeGreaterThan(1);
    const db = new Database(path.join(home, "hub.db"));
    db.prepare("UPDATE seats SET pid = ? WHERE seat = ?").run(shellPid, seat);
    db.close();
    fs.writeFileSync(go, "1");
    let holding = false;
    for (let i = 0; i < 40 && proc.exitCode === null; i++) {
      await Bun.sleep(50);
      const who = (await (
        await fetch(`http://localhost/v0/who?seat=${encodeURIComponent(seat)}`, { unix: sock })
      ).json()) as { seats: Array<{ wake?: string }> };
      if (who.seats[0]?.wake === "hold") {
        holding = true;
        break;
      }
    }
    const errSoFar = holding ? "" : await new Response(proc.stderr).text();
    expect(holding, errSoFar).toBe(true);
    await send(from, epoch, seat, text);
    expect(await proc.exited).toBe(0);
    const out = await new Response(proc.stdout).text();
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
  }

  test("formatHookPayload: agy inject and continue, Stop block, AfterAgent deny", () => {
    const msgs = [{ sentAt: "t", from: "a@m", to: "b@m", messageId: "id", text: "hi" }];
    expect(JSON.parse(formatHookPayload("Stop", msgs, "agy")).decision).toBe("continue");
    for (const event of ["PreInvocation", "PostInvocation", "SessionStart"]) {
      const body = JSON.parse(formatHookPayload(event, msgs, "agy"));
      expect(body.injectSteps[0].systemMessage.systemMessage).toBe("Run talky unread.");
    }
    expect(JSON.parse(formatHookPayload("AfterAgent", msgs, "agy")).decision).toBe("deny");
    expect(JSON.parse(formatHookPayload("Stop", msgs, "cursor-agent")).decision).toBe("block");
    for (const event of ["sessionStart", "postToolUse"]) {
      const body = JSON.parse(formatHookPayload(event, msgs, "cursor-agent", "lead")) as { additional_context: string };
      expect(Object.keys(body)).toEqual(["additional_context"]);
      expect(body.additional_context).toContain("hi");
      expect(body.additional_context).toContain("lead");
    }
    expect(JSON.parse(formatHookPayload("PostToolUse", msgs, "claude")).hookSpecificOutput.hookEventName).toBe(
      "PostToolUse",
    );
  });

  test("agy: PreInvocation injectSteps and Stop decision continue", async () => {
    const epoch = await join("agyfrom@m2", "agy");
    await join("agyto@m2", "agy");
    await send("agyfrom@m2", epoch, "agyto@m2", "agy-pre");
    const pre = await hook("agyto@m2", "agy", "PreInvocation");
    expect(pre.status).toBe(200);
    const preBody = (await pre.json()) as {
      injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
    };
    expect(preBody.injectSteps[0].systemMessage.systemMessage).toBe("Run talky unread.");
    expect(pre.headers.get("Talky-Offer")).toBeNull();

    await send("agyfrom@m2", epoch, "agyto@m2", "agy-stop");
    const stop = await hook("agyto@m2", "agy", "Stop");
    expect(stop.status).toBe(200);
    const stopBody = (await stop.json()) as { decision: string; reason: string };
    expect(stopBody.decision).toBe("continue");
    expect(stopBody.reason).toContain("agy-stop");
  });

  test("agy: Stop --hold idle-wake emits decision continue", async () => {
    const epoch = await join("agyholdfrom@m2", "agy");
    await join("agyhold@m2", "agy");
    const out = await holdWake("agyhold@m2", "agy", "agy-idle", "agyholdfrom@m2", epoch);
    const body = JSON.parse(out) as { decision: string; reason: string };
    expect(body.decision).toBe("continue");
    expect(body.reason).toContain("agy-idle");
  }, 15000);

  test("agy: empty --cli falls back to the seat cli on hold", async () => {
    const epoch = await join("agyfbfrom@m2", "agy");
    await join("agyfb@m2", "agy");
    const proc = Bun.spawn(
      ["bun", cliPath, "wait", "--as", "agyfb@m2", "--hook", "Stop", "--cli", "auto", "--timeout", "8"],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, TALKYAI_HOME: home } },
    );
    let holding = false;
    for (let i = 0; i < 40 && proc.exitCode === null; i++) {
      await Bun.sleep(50);
      const who = (await (
        await fetch("http://localhost/v0/who?seat=agyfb%40m2", { unix: sock })
      ).json()) as { seats: Array<{ wake?: string }> };
      if (who.seats[0]?.wake === "hold") {
        holding = true;
        break;
      }
    }
    expect(holding).toBe(true);
    await send("agyfbfrom@m2", epoch, "agyfb@m2", "agy-fallback");
    expect(await proc.exited).toBe(0);
    const body = JSON.parse(await new Response(proc.stdout).text()) as { decision: string; reason: string };
    expect(body.decision).toBe("continue");
    expect(body.reason).toContain("agy-fallback");
  }, 15000);

  test("cursor-agent: passive PostToolUse is 204, Stop always delegates unverified output to a hold", async () => {
    const epoch = await join("curfrom@m2", "cursor-agent");
    await join("curto@m2", "cursor-agent");

    const empty = await hook("curto@m2", "cursor-agent", "Stop");
    expect(empty.status).toBe(204);
    expect(empty.headers.get("Talky-Hold")).toBe("1");

    await send("curfrom@m2", epoch, "curto@m2", "cur-stop");
    const passive = await hook("curto@m2", "cursor-agent", "PostToolUse");
    expect(passive.status).toBe(204);
    expect(passive.headers.get("Talky-Hold")).toBeNull();
    expect(await passive.text()).toBe("");
    const stop = await hook("curto@m2", "cursor-agent", "Stop");
    expect(stop.status).toBe(204);
    expect(stop.headers.get("Talky-Hold")).toBe("1");
    expect(stop.headers.get("Talky-Through")).toBeNull();

    const t0 = Date.now();
    const proc = Bun.spawn(
      ["bun", cliPath, "wait", "--as", "curto@m2", "--mode", "listener", "--async-rewake", "--timeout", "8"],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, TALKYAI_HOME: home } },
    );
    try {
      expect(await proc.exited).toBe(0);
      expect(Date.now() - t0).toBeLessThan(2000);
    } finally {
      proc.kill();
    }
  });


  test("cursor-agent native events: additional_context on sessionStart and postToolUse, PascalCase PostToolUse stays 204", async () => {
    const epoch = await join("cnfrom@m2", "cursor-agent");
    await join("cnto@m2", "cursor-agent");
    expect((await hook("cnto@m2", "cursor-agent", "sessionStart")).status).toBe(204);
    expect((await hook("cnto@m2", "cursor-agent", "PostToolUse")).status).toBe(204);
    await send("cnfrom@m2", epoch, "cnto@m2", "CUR_SS_OK");
    const start = await hook("cnto@m2", "cursor-agent", "sessionStart");
    expect(start.status).toBe(200);
    const startBody = (await start.json()) as { additional_context: string };
    expect(startBody.additional_context).toBe("Run talky unread.");
    expect(startBody).not.toHaveProperty("decision");
    await send("cnfrom@m2", epoch, "cnto@m2", "CUR_PTU_OK");
    const post = await hook("cnto@m2", "cursor-agent", "postToolUse");
    expect(post.status).toBe(200);
    expect(((await post.json()) as { additional_context: string }).additional_context).toBe("Run talky unread.");
    expect((await hook("cnto@m2", "cursor-agent", "sessionEnd")).status).toBe(204);

    await send("cnfrom@m2", epoch, "cnto@m2", "CUR_HOOK_OK");
    const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), "talky-cur-hook-"));
    try {
      const pidfile = path.join(hookDir, "pid");
      const goFile = path.join(hookDir, "go");
      const proc = Bun.spawn(["/bin/sh", "-c", 'echo $$ > "$PIDFILE"\nwhile [ ! -f "$GO" ]; do sleep 0.02; done\n"$HOOK" hook postToolUse --cli cursor-agent --bun "$BUN"\nstatus=$?\nexit $status'], {
        stdout: "pipe", stderr: "pipe",
        env: { ...process.env, TALKYAI_HOME: home, TALKY_SEAT: "ignored@lab", PIDFILE: pidfile, GO: goFile, HOOK: hookPath, BUN: process.execPath },
      });
      let shellPid = 0;
      for (let i = 0; i < 100 && !shellPid; i++) {
        if (fs.existsSync(pidfile)) {
          const n = Number(fs.readFileSync(pidfile, "utf8").trim());
          if (n > 1) shellPid = n;
        }
        if (!shellPid) await Bun.sleep(20);
      }
      expect(shellPid).toBeGreaterThan(1);
      const rejoined = await fetch("http://localhost/v0/join", {
        method: "POST", unix: sock, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seat: "cnto@m2", cli: "cursor-agent", machine: os.hostname(), pid: shellPid, cwd: process.cwd(), joinedAt: new Date().toISOString() }),
      });
      expect(rejoined.status).toBe(200);
      fs.writeFileSync(goFile, "1");
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      expect((JSON.parse(stdout) as { additional_context: string }).additional_context).toBe("Run talky unread.");
    } finally {
      fs.rmSync(hookDir, { recursive: true, force: true });
    }

    const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), "talky-cur-parent-"));
    try {
      const parentBin = path.join(parentDir, "cursor-agent");
      fs.copyFileSync(process.execPath, parentBin);
      fs.chmodSync(parentBin, 0o755);
      const launcher = path.join(parentDir, "launch.ts");
      const ready = path.join(parentDir, "ready");
      const go = path.join(parentDir, "go");
      fs.writeFileSync(launcher, [
        'import * as fs from "node:fs";',
        'const [hook, bun, ready, go] = process.argv.slice(2);',
        'const first = Bun.spawn([hook, "hook", "sessionStart", "--cli", "cursor-agent", "--bun", bun], { stdout: "pipe", stderr: "pipe", env: process.env });',
        'const [stdout, stderr, code] = await Promise.all([new Response(first.stdout).text(), new Response(first.stderr).text(), first.exited]);',
        'fs.writeFileSync(ready, "1");',
        'while (!fs.existsSync(go)) await Bun.sleep(20);',
        'const second = Bun.spawn([hook, "hook", "postToolUse", "--cli", "cursor-agent", "--bun", bun], { stdout: "pipe", stderr: "pipe", env: process.env });',
        'const [stdout2, stderr2, code2] = await Promise.all([new Response(second.stdout).text(), new Response(second.stderr).text(), second.exited]);',
        'process.stdout.write(JSON.stringify({ stdout, stderr, code, stdout2, stderr2, code2 }));',
      ].join("\n"));
      const joined = Bun.spawn([parentBin, launcher, hookPath, process.execPath, ready, go], {
        stdout: "pipe", stderr: "pipe",
        env: { ...process.env, TALKYAI_HOME: home, TALKY_SEAT: "curlive@m2" },
      });
      for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await Bun.sleep(50);
      expect(fs.existsSync(ready)).toBe(true);
      const who = await (await fetch("http://localhost/v0/who?seat=curlive%40m2", { unix: sock })).json() as { seats: Array<{ pid?: number }> };
      expect(who.seats[0]?.pid).toBe(joined.pid);
      await send("cnfrom@m2", epoch, "curlive@m2", "CUR_JOIN_OK");
      fs.writeFileSync(go, "1");
      const [wrapped, joinErr, joinCode] = await Promise.all([new Response(joined.stdout).text(), new Response(joined.stderr).text(), joined.exited]);
      expect(joinCode, joinErr + wrapped).toBe(0);
      const body = JSON.parse(wrapped) as { stdout: string; stderr: string; code: number; stdout2: string; stderr2: string; code2: number };
      expect(body.code, body.stderr).toBe(0);
      expect(body.stdout).not.toContain("epoch=");
      expect(body.stdout).toBe("");
      expect(body.code2, body.stderr2).toBe(0);
      expect((JSON.parse(body.stdout2) as { additional_context: string }).additional_context).toBe("Run talky unread.");
    } finally {
      fs.rmSync(parentDir, { recursive: true, force: true });
    }
  }, 30000);

  test("cursor-agent: Stop --hold idle-wake emits decision block", async () => {
    const epoch = await join("curholdfrom@m2", "cursor-agent");
    await join("curhold@m2", "cursor-agent");
    const out = await holdWake("curhold@m2", "cursor-agent", "cur-idle", "curholdfrom@m2", epoch);
    const body = JSON.parse(out) as { decision: string; reason: string };
    expect(body.decision).toBe("block");
    expect(body.reason).toBe("Run talky unread.");
  }, 15000);

  test("manual cli=unknown seat listens and receives on wait --as", async () => {
    const epoch = await join("manual@m2", "unknown");
    const proc = Bun.spawn(
      ["bun", cliPath, "wait", "--as", "manual@m2", "--mode", "listener", "--timeout", "8"],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, TALKYAI_HOME: home } },
    );
    let listening = false;
    for (let i = 0; i < 40 && proc.exitCode === null; i++) {
      await Bun.sleep(50);
      const who = (await (
        await fetch("http://localhost/v0/who?seat=manual%40m2", { unix: sock })
      ).json()) as { seats: Array<{ wake?: string }> };
      if (who.seats[0]?.wake === "listener") {
        listening = true;
        break;
      }
    }
    expect(listening).toBe(true);
    await send("manual@m2", epoch, "manual@m2", "manual-listen");
    expect(await proc.exited).toBe(0);
    expect(await new Response(proc.stdout).text()).toContain("manual-listen");
  }, 15000);

  test("hook cli=auto resolves a grok seat by pid", async () => {
    const sleeper = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    const grokPid = sleeper.pid;
    try {
      const fromEpoch = await join("autogrokfrom@m2", "claude");
      const joined = await fetch("http://localhost/v0/join", {
        method: "POST",
        unix: sock,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seat: "autogrok@m2",
          cli: "grok",
          machine: os.hostname(),
          pid: grokPid,
          cwd: process.cwd(),
          joinedAt: new Date().toISOString(),
        }),
      });
      if (joined.status !== 200) throw new Error(await joined.text());

      const empty = await fetch(`http://localhost/v0/hook?pid=${grokPid}&cli=auto&event=Stop`, {
        method: "POST",
        unix: sock,
      });
      expect(empty.status).toBe(204);
      expect(empty.headers.get("Talky-Hold")).toBe("1");
      const who = (await (await fetch("http://localhost/v0/who?seat=autogrok%40m2", { unix: sock })).json()) as {
        seats: Array<{ state?: string; source?: string }>;
      };
      expect(who.seats[0]?.state).toBe("idle");
      expect(who.seats[0]?.source).toBe("hook");

      await send("autogrokfrom@m2", fromEpoch, "autogrok@m2", "auto-stop");
      const passive = await fetch(`http://localhost/v0/hook?pid=${grokPid}&cli=auto&event=PostToolUse`, {
        method: "POST",
        unix: sock,
      });
      expect(passive.status).toBe(204);
      expect(passive.headers.get("Talky-Hold")).toBeNull();
      expect(await passive.text()).toBe("");
      const pending = (await (await fetch("http://localhost/v0/who?seat=autogrok%40m2", { unix: sock })).json()) as {
        seats: Array<{ unread?: number }>;
      };
      expect(pending.seats[0]?.unread).toBeGreaterThan(0);
      const held = await fetch(`http://localhost/v0/hook?pid=${grokPid}&cli=auto&event=Stop`, {
        method: "POST",
        unix: sock,
      });
      expect(held.status).toBe(204);
      expect(held.headers.get("Talky-Hold")).toBe("1");
      expect(held.headers.get("Talky-Through")).toBeNull();

      const proc = Bun.spawn(
        ["bun", cliPath, "wait", "--as", "autogrok@m2", "--mode", "listener", "--async-rewake", "--timeout", "8"],
        { stdout: "pipe", stderr: "pipe", env: { ...process.env, TALKYAI_HOME: home } },
      );
      const t0 = Date.now();
      expect(await proc.exited).toBe(0);
      expect(Date.now() - t0).toBeLessThan(2000);
    } finally {
      sleeper.kill();
    }
  }, 15000);

});
