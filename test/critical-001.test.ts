import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { HubDb } from "../src/delivery/db.ts";
import { TalkyHub } from "../src/delivery/hub.ts";
import { formatHookPayload, uuidv7 } from "../src/shared/config.ts";
import { getProcessInfo, linuxStartedAt } from "../src/shared/proc.ts";

const cliPath = path.resolve(import.meta.dir, "../src/cli.ts");
const hookPath = path.resolve(import.meta.dir, "../hooks/talky");
const repoRoot = path.resolve(import.meta.dir, "..");
const modeOf = (file: string) => fs.statSync(file).mode & 0o777;

async function withHub<T>(fn: (ctx: { home: string; sock: string; hub: TalkyHub }) => Promise<T>): Promise<T> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-c001-"));
  const prev = process.env.TALKYAI_HOME;
  process.env.TALKYAI_HOME = home;
  const hub = new TalkyHub();
  try {
    await hub.start();
    return await fn({ home, sock: path.join(home, "hub.sock"), hub });
  } finally {
    try { hub.stop(); } catch { /* already stopped */ }
    if (prev === undefined) delete process.env.TALKYAI_HOME;
    else process.env.TALKYAI_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function post(sock: string, pathname: string, body?: unknown, query = ""): Promise<Response> {
  return fetch(`http://localhost${pathname}${query}`, {
    method: pathname.startsWith("/v0/hook") || body !== undefined ? "POST" : "GET",
    unix: sock,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body),
  } as RequestInit);
}

async function join(sock: string, body: Record<string, unknown>) {
  const res = await post(sock, "/v0/join", {
    cli: "claude",
    cliVersion: body.cli === "vibe" ? "3.1.4" : !body.cli || body.cli === "claude" ? "2.1.348" : undefined,
    machine: os.hostname(),
    pid: process.pid,
    cwd: process.cwd(),
    joinedAt: new Date().toISOString(),
    ...body,
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`join ${res.status} ${text}`);
  return JSON.parse(text) as { seat: string; epoch: number; row: { seat: string; startedAt?: string } };
}

async function send(sock: string, from: string, epoch: number, to: string, text: string) {
  const res = await post(sock, "/v0/send", { seat: from, epoch, to, text, messageId: uuidv7() });
  const body = await res.json() as { seq: number; messageId: string; error?: { message: string } };
  if (res.status !== 200) throw new Error(`send ${res.status} ${JSON.stringify(body)}`);
  return body;
}

describe.serial("critical pre-0.0.1 fixes", () => {
  test("package is 0.0.1 MIT and either private or configured with a public repository", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      name: string; private?: boolean; version: string; license: string; files: string[]; repository?: string | { url?: string };
    };
    expect(pkg.name).toBe("talkyai");
    const repoUrl = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
    expect(pkg.private === true || (typeof repoUrl === "string" && repoUrl.trim().length > 0)).toBe(true);
    expect(pkg.version).toBe("0.0.1");
    expect(pkg.license).toBe("MIT");
    expect(pkg.files).toContain("LICENSE");
    const license = fs.readFileSync(path.join(repoRoot, "LICENSE"), "utf8");
    expect(license).toContain("MIT License");
    expect(license).toContain("Copyright (c) 2026 TalkyAI contributors");
  });

  test("linux starttime uses 100 Hz and falls back when the stat clock is missing", () => {
    const fields = ["S", "1", "1", "1", "0", "-1", "0", "0", "0", "0", "0", "0", "0", "0", "0", "20", "0", "1", "0", "500"];
    expect(fields).toHaveLength(20);
    expect(fields[19]).toBe("500");
    const stat = `9 (my agent) ${fields.join(" ")}`;
    const btime = 1_700_000_000;
    expect(linuxStartedAt(stat, btime)).toBe(new Date((btime + 5) * 1000).toISOString());
    expect(linuxStartedAt(stat, 0, btime * 1000)).toBe(new Date(btime * 1000).toISOString());
    expect(linuxStartedAt("broken", 0, 0)).toBeUndefined();
  });

  test("hub files are 0700 and 0600", async () => {
    await withHub(async ({ home, sock }) => {
      expect(modeOf(home)).toBe(0o700);
      expect(modeOf(path.join(home, "hub.lock"))).toBe(0o700);
      expect(modeOf(path.join(home, "hub.lock", "lock.db"))).toBe(0o600);
      expect(modeOf(path.join(home, "hub.db"))).toBe(0o600);
      expect(modeOf(sock)).toBe(0o600);
    });
  });

  test("hub db uses WAL and synchronous NORMAL", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-c001-wal-"));
    const prev = process.env.TALKYAI_HOME;
    process.env.TALKYAI_HOME = home;
    let db: HubDb | undefined;
    try {
      db = new HubDb(path.join(home, "hub.db"));
      const journal = db.prep("PRAGMA journal_mode").get() as { journal_mode: string };
      const sync = db.prep("PRAGMA synchronous").get() as { synchronous: number };
      expect(journal.journal_mode).toBe("wal");
      expect(sync.synchronous).toBe(1);
    } finally {
      db?.close();
      if (prev === undefined) delete process.env.TALKYAI_HOME;
      else process.env.TALKYAI_HOME = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("shown requires an exact issued through and epoch", async () => {
    await withHub(async ({ sock }) => {
      const a = await join(sock, { seat: "a@lab" });
      const b = await join(sock, { seat: "b@lab" });
      const first = await send(sock, "a@lab", a.epoch, "b@lab", "one");
      const spoof = await post(sock, "/v0/hook/shown", undefined, `?seat=${encodeURIComponent("b@lab")}&through=${first.seq}`);
      expect(spoof.status).toBe(204);
      const before = await (await fetch(`http://localhost/v0/unread?seat=${encodeURIComponent("b@lab")}&epoch=${b.epoch}`, { unix: sock })).json() as { messages: unknown[] };
      expect(before.messages).toHaveLength(1);
      const hook = await post(sock, "/v0/hook", undefined, `?seat=${encodeURIComponent("b@lab")}&pid=${process.pid}&cli=claude&event=Stop`);
      expect(hook.status).toBe(200);
      const through = Number(hook.headers.get("Talky-Through"));
      const epoch = Number(hook.headers.get("Talky-Epoch"));
      const offer = hook.headers.get("Talky-Offer");
      expect(through).toBe(first.seq);
      expect(epoch).toBe(b.epoch);
      expect(offer).toBeTruthy();
      const second = await send(sock, "a@lab", a.epoch, "b@lab", "two");
      expect((await post(sock, "/v0/hook/shown", undefined, `?seat=${encodeURIComponent("b@lab")}&through=${second.seq}&epoch=${epoch}`)).status).toBe(204);
      let after = await (await fetch(`http://localhost/v0/unread?seat=${encodeURIComponent("b@lab")}&epoch=${b.epoch}`, { unix: sock })).json() as { messages: Array<{ text: string }> };
      expect(after.messages.map((m) => m.text)).toEqual(["one", "two"]);
      expect((await post(sock, "/v0/hook/shown", undefined, `?seat=${encodeURIComponent("b@lab")}&pid=${process.pid}&through=${through}&epoch=${epoch}&offer=${offer}`)).status).toBe(204);
      after = await (await fetch(`http://localhost/v0/unread?seat=${encodeURIComponent("b@lab")}&epoch=${b.epoch}`, { unix: sock })).json() as { messages: Array<{ text: string }> };
      expect(after.messages.map((m) => m.text)).toEqual(["two"]);
    });
  });

  test("an oversized send body is 413 and a custom link command is 403 without the env", async () => {
    await withHub(async ({ sock }) => {
      const big = await post(sock, "/v0/send", "x".repeat(262_145));
      expect(big.status).toBe(413);
      expect((await big.json()).error.code).toBe("too_large");
      const bad = await post(sock, "/v0/send", "{");
      expect(bad.status).toBe(400);
      expect((await bad.json()).error.code).toBe("bad_request");
    });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-c001-cmd-"));
    const env = { ...process.env, TALKYAI_HOME: home } as Record<string, string>;
    delete env.TALKY_ALLOW_LINK_CMD;
    const proc = Bun.spawn([process.execPath, cliPath, "hub"], { env, stdout: "ignore", stderr: "ignore" });
    const sock = path.join(home, "hub.sock");
    try {
      let up = false;
      for (let i = 0; i < 80; i++) {
        try { if ((await fetch("http://localhost/v0/health", { unix: sock })).ok) { up = true; break; } } catch { /* starting */ }
        await Bun.sleep(25);
      }
      expect(up).toBe(true);
      const denied = await post(sock, "/v0/links", { host: "box.example", cmd: ["echo", "ok"] });
      expect(denied.status).toBe(403);
      expect((await denied.json()).error.code).toBe("forbidden");
    } finally {
      try { proc.kill("SIGKILL"); } catch { /* gone */ }
      await proc.exited.catch(() => 0);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("a persisted custom link command does not spawn after restart without the env", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-c001-resume-"));
    const marker = path.join(home, "spawned");
    const script = path.join(home, "mark.sh");
    fs.writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`);
    fs.chmodSync(script, 0o755);
    const env = { ...process.env, TALKYAI_HOME: home } as Record<string, string>;
    delete env.TALKY_ALLOW_LINK_CMD;
    const sock = path.join(home, "hub.sock");
    const start = () => Bun.spawn([process.execPath, cliPath, "hub"], { env, stdout: "ignore", stderr: "ignore" });
    const waitUp = async () => {
      for (let i = 0; i < 100; i++) {
        try { if ((await fetch("http://localhost/v0/health", { unix: sock })).ok) return true; } catch { /* starting */ }
        await Bun.sleep(25);
      }
      return false;
    };
    const stop = async (proc: ReturnType<typeof Bun.spawn>) => {
      try { proc.kill("SIGKILL"); } catch { /* gone */ }
      await proc.exited.catch(() => 0);
    };
    let first: ReturnType<typeof Bun.spawn> | undefined;
    let second: ReturnType<typeof Bun.spawn> | undefined;
    try {
      first = start();
      expect(await waitUp()).toBe(true);
      await stop(first);
      const db = new Database(path.join(home, "hub.db"));
      db.prepare("INSERT INTO links (host, cmd_json, active, accept_new) VALUES (?, ?, 1, 1)").run("box.example", JSON.stringify(["/bin/sh", script]));
      db.close();
      second = start();
      expect(await waitUp()).toBe(true);
      await Bun.sleep(250);
      expect(fs.existsSync(marker)).toBe(false);
      const body = await (await fetch("http://localhost/v0/links", { unix: sock })).json() as { links: Array<{ host: string; error: string | null; connected: boolean }> };
      expect(body.links.map((row) => row.host)).toEqual(["box.example"]);
      expect(body.links[0].error).toBe("forbidden");
      expect(body.links[0].connected).toBe(false);
    } finally {
      if (second) await stop(second);
      if (first) await stop(first);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("a single --cmd argument stays one argv element", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-c001-argv-"));
    let body: { cmd?: string[] } | null = null;
    const server = Bun.serve({
      unix: path.join(home, "hub.sock"),
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/v0/health") return Response.json({ ok: true });
        body = await req.json() as { cmd?: string[] };
        return Response.json({ host: "box", peerId: "11111111-1111-4111-8111-111111111111", peerName: "n", connected: true });
      },
    });
    try {
      const proc = Bun.spawn([process.execPath, cliPath, "link", "box", "--cmd", "bun peer.ts"], {
        env: { ...process.env, TALKYAI_HOME: home }, stdout: "pipe", stderr: "pipe",
      });
      expect(await proc.exited).toBe(0);
      expect(body?.cmd).toEqual(["bun peer.ts"]);
    } finally {
      server.stop(true);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("hooks/talky ignores a CRLF seat and falls back to bun", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-c001-hook-"));
    let hits = 0, url = "";
    const server = Bun.serve({
      unix: path.join(home, "hub.sock"),
      fetch(req) { url = req.url; hits++; return new Response(null, { status: 204 }); },
    });
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "talky-c001-bin-"));
    try {
      const bad = Bun.spawn([hookPath, "hook", "Stop", "--cli", "claude"], {
        env: { ...process.env, TALKYAI_HOME: home, TALKY_SEAT: "alice@lab\r\n" },
        stdout: "pipe", stderr: "pipe",
      });
      expect(await bad.exited).toBe(0);
      expect(hits).toBe(1);
      expect(url).not.toContain("seat=");
      expect(url).not.toContain("alice");
      fs.writeFileSync(path.join(bin, "perl"), "#!/bin/sh\nexit 86\n");
      fs.chmodSync(path.join(bin, "perl"), 0o755);
      const missingBun = path.join(bin, "missing-bun");
      const diagEnv = { ...process.env, TALKYAI_HOME: home, PATH: `${bin}:/bin`, HOME: home, TALKY_SEAT: "alice@lab" };
      delete diagEnv.TALKY_BUN;
      const diag = Bun.spawn([hookPath, "hook", "Stop", "--cli", "claude", "--bun", missingBun], {
        env: diagEnv,
        stdout: "pipe", stderr: "pipe",
      });
      const diagErr = await new Response(diag.stderr).text();
      expect(await diag.exited).toBe(0);
      expect(diagErr).toBe("talky: perl and bun unavailable\n");
      expect(hits).toBe(1);
      const fell = Bun.spawn([hookPath, "hook", "Stop", "--cli", "claude", "--bun", process.execPath], {
        env: { ...process.env, TALKYAI_HOME: home, PATH: `${bin}:/usr/bin:/bin`, HOME: home, TALKY_SEAT: "alice@lab" },
        stdout: "pipe", stderr: "pipe",
      });
      const [fellOut, fellErr] = await Promise.all([new Response(fell.stdout).text(), new Response(fell.stderr).text()]);
      expect(await fell.exited).toBe(0);
      expect(fellOut).toBe("");
      expect(fellErr).toBe("");
      expect(hits).toBe(2);
      const beforeStub = hits;
      fs.writeFileSync(path.join(bin, "perl"), "#!/bin/sh\nexit 127\n");
      const stub = Bun.spawn([hookPath, "hook", "Stop", "--cli", "claude", "--bun", process.execPath], {
        env: { ...process.env, TALKYAI_HOME: home, PATH: `${bin}:/usr/bin:/bin`, HOME: home, TALKY_SEAT: "alice@lab" },
        stdout: "pipe", stderr: "pipe",
      });
      const [stubOut, stubErr] = await Promise.all([new Response(stub.stdout).text(), new Response(stub.stderr).text()]);
      expect(await stub.exited).toBe(0);
      expect(stubOut).toBe("");
      expect(stubErr).toBe("");
      expect(hits).toBeGreaterThan(beforeStub);
    } finally {
      server.stop(true);
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  test("REG-7 join without --pid is refused from a reparented shell", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-c001-reg7-"));
    const errFile = path.join(home, "err");
    const codeFile = path.join(home, "code");
    const py = path.join(home, "reparent.py");
    fs.writeFileSync(py, `import os, sys, time
errf, codef, exe, cli, home = sys.argv[1:]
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
        fd = os.open(errf, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
        os.dup2(fd, 2)
        dev = os.open("/dev/null", os.O_RDWR)
        os.dup2(dev, 0)
        os.dup2(dev, 1)
        env = os.environ.copy()
        env["TALKYAI_HOME"] = home
        env.pop("TALKY_ALLOW_LINK_CMD", None)
        os.execve(exe, [exe, cli, "join", "plain@m2", "--cli", "unknown"], env)
    else:
        _, status = os.waitpid(c, 0)
        rc = os.waitstatus_to_exitcode(status)
        open(codef, "w").write(f"ppid={ppid}\\nrc={rc}\\n")
        os._exit(0)
else:
    os.waitpid(a, 0)
    for _ in range(50):
        if os.path.exists(codef):
            break
        time.sleep(0.1)
    sys.exit(0 if os.path.exists(codef) else 1)
`);
    const proc = Bun.spawn(["python3", py, errFile, codeFile, process.execPath, cliPath, home], { stdout: "pipe", stderr: "pipe" });
    const stderr = await new Response(proc.stderr).text();
    expect(await proc.exited).toBe(0);
    const code = fs.readFileSync(codeFile, "utf8");
    expect(code).toContain("ppid=1");
    expect(code).toContain("rc=1");
    expect(fs.readFileSync(errFile, "utf8")).toContain("Could not detect a CLI parent process; pass --pid <pid>");
    expect(stderr).toBe("");
    fs.rmSync(home, { recursive: true, force: true });
  });

  test("cursor-agent passive PostToolUse stays 204 and Stop requests a bounded hold", async () => {
    await withHub(async ({ sock }) => {
      const from = await join(sock, { seat: "cf@lab", cli: "cursor-agent" });
      const to = await join(sock, { seat: "ct@lab", cli: "cursor-agent" });
      const empty = await post(sock, "/v0/hook", undefined, `?seat=${encodeURIComponent("ct@lab")}&pid=${process.pid}&cli=cursor-agent&event=Stop`);
      expect(empty.status).toBe(204);
      expect(empty.headers.get("Talky-Hold")).toBe("1");
      await send(sock, "cf@lab", from.epoch, "ct@lab", "hidden");
      const passive = await post(sock, "/v0/hook", undefined, `?seat=${encodeURIComponent("ct@lab")}&pid=${process.pid}&cli=cursor-agent&event=PostToolUse`);
      expect(passive.status).toBe(204);
      expect(passive.headers.get("Talky-Hold")).toBeNull();
      expect(await passive.text()).toBe("");
      const stop = await post(sock, "/v0/hook", undefined, `?seat=${encodeURIComponent("ct@lab")}&pid=${process.pid}&cli=cursor-agent&event=Stop`);
      expect(stop.status).toBe(204);
      expect(stop.headers.get("Talky-Hold")).toBe("1");
      expect(stop.headers.get("Talky-Through")).toBeNull();
      const wait = await fetch(`http://localhost/v0/wait?seat=ct%40lab&epoch=${to.epoch}&mode=hold&hook=Stop&pid=${process.pid}&cli=cursor-agent`, { unix: sock });
      expect(wait.headers.has("Talky-Offer")).toBeFalse();
      expect(JSON.parse((await wait.json() as any).output)).toEqual({ decision: "block", reason: "Run talky unread." });
      const unread = await (await fetch(`http://localhost/v0/unread?seat=${encodeURIComponent("ct@lab")}&epoch=${to.epoch}`, { unix: sock })).json() as { messages: unknown[] };
      expect(unread.messages).toHaveLength(1);
    });
  });

  test("DISC-7 reuses a derived seat when the live startedAt differs and when EPERM hides the pid", async () => {
    await withHub(async ({ sock }) => {
      const ancient = "1999-01-01T00:00:00.000Z";
      const base = { hook: true, machine: os.hostname(), pid: process.pid, cwd: process.cwd(), joinedAt: new Date().toISOString() };
      const first = await join(sock, { ...base, cli: "claude", startedAt: ancient });
      const second = await join(sock, { ...base, cli: "claude", startedAt: ancient });
      expect(second.seat).toBe(first.seat);
      const live = getProcessInfo(process.pid)?.startedAt;
      expect(live).toBeTruthy();
      expect(live).not.toBe(ancient);
      const kept = await join(sock, { ...base, cli: "codex", startedAt: live });
      const other = await join(sock, { ...base, cli: "codex", startedAt: live });
      expect(other.seat).toBe(kept.seat);
      let eperm = false;
      try { process.kill(1, 0); } catch (err) { eperm = (err as NodeJS.ErrnoException).code === "EPERM"; }
      expect(eperm).toBe(true);
      const foreign = { ...base, cli: "agy", pid: 1 };
      delete (foreign as { startedAt?: string }).startedAt;
      const one = await join(sock, foreign);
      const two = await join(sock, foreign);
      expect(two.seat).toBe(one.seat);
    });
  });

  test("WAKE-10 refuses a hold while a listener is open", async () => {
    await withHub(async ({ sock }) => {
      const row = await join(sock, { seat: "w@lab" });
      const ac = new AbortController();
      const first = fetch(`http://localhost/v0/wait?seat=${encodeURIComponent("w@lab")}&epoch=${row.epoch}&mode=listener&timeout=5`, { unix: sock, signal: ac.signal });
      await Bun.sleep(80);
      const t0 = Date.now();
      const hold = await fetch(`http://localhost/v0/wait?seat=${encodeURIComponent("w@lab")}&epoch=${row.epoch}&mode=hold&timeout=5`, { unix: sock });
      expect(hold.status).toBe(204);
      expect(Date.now() - t0).toBeLessThan(1000);
      ac.abort();
      await first.catch(() => undefined);
    });
  });

  test("HTTP-19 a storage failure is 500 internal", async () => {
    await withHub(async ({ home, sock }) => {
      const sender = await join(sock, { seat: "s@grp" });
      await join(sock, { seat: "r@grp" });
      const raw = new Database(path.join(home, "hub.db"));
      raw.exec("CREATE TRIGGER fail_send BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk'); END;");
      try {
        const res = await post(sock, "/v0/send", { seat: "s@grp", epoch: sender.epoch, to: "r@grp", text: "boom", messageId: uuidv7() });
        const body = await res.json() as { error: { code: string; message: string } };
        expect(res.status).toBe(500);
        expect(body.error.code).toBe("internal");
        expect(body.error.message).toContain("disk");
      } finally {
        raw.exec("DROP TRIGGER fail_send;");
        raw.close();
      }
    });
  });

  test("vibe pre_agent is snake_case, post_agent denies, and --hold runs", async () => {
    const msg = [{ sentAt: "t", from: "a@b", to: "c@d", messageId: "m", text: "hello" }];
    const pre = JSON.parse(formatHookPayload("pre_agent", msg, "vibe"));
    expect(pre.hook_specific_output.additional_context).toContain("hello");
    expect(pre.hookSpecificOutput).toBeUndefined();
    const denied = JSON.parse(formatHookPayload("post_agent", msg, "vibe"));
    expect(denied.decision).toBe("deny");
    expect(denied.reason).toContain("hello");
    const started = JSON.parse(formatHookPayload("session_start", msg, "vibe"));
    expect(started.hook_specific_output.additional_context).toContain("hello");
    await withHub(async ({ home, sock }) => {
      const from = await join(sock, { seat: "vf@lab", cli: "vibe" });
      await join(sock, { seat: "vt@lab", cli: "vibe" });
      await send(sock, "vf@lab", from.epoch, "vt@lab", "vibe-hi");
      const hooked = await post(sock, "/v0/hook", undefined, `?seat=${encodeURIComponent("vt@lab")}&pid=${process.pid}&cli=vibe&event=pre_agent`);
      expect(hooked.status).toBe(200);
      const payload = await hooked.json() as { hook_specific_output: { additional_context: string } };
      expect(payload.hook_specific_output.additional_context).toContain("vibe-hi");
      await send(sock, "vf@lab", from.epoch, "vt@lab", "vibe-bye");
      const agent = await post(sock, "/v0/hook", undefined, `?seat=${encodeURIComponent("vt@lab")}&pid=${process.pid}&cli=vibe&event=post_agent`);
      expect(agent.status).toBe(200);
      const decision = await agent.json() as { decision: string; reason: string };
      expect(decision.decision).toBe("deny");
      expect(decision.reason).toContain("vibe-bye");
      await join(sock, { seat: "vh@lab", cli: "vibe" });
      const empty = await post(sock, "/v0/hook", undefined, `?seat=${encodeURIComponent("vh@lab")}&pid=${process.pid}&cli=vibe&event=post_agent`);
      expect(empty.status).toBe(204);
      expect(empty.headers.get("Talky-Hold")).toBe("1");
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "talky-c001-bun-"));
      const log = path.join(bin, "bun.log");
      fs.writeFileSync(path.join(bin, "bun"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$BUN_LOG\"\nexit 0\n");
      fs.chmodSync(path.join(bin, "bun"), 0o755);
      try {
        const held = Bun.spawn([hookPath, "hook", "post_agent", "--cli", "vibe", "--hold"], {
          env: { ...process.env, TALKYAI_HOME: home, PATH: `${bin}:/usr/bin:/bin`, BUN_LOG: log, HOME: home, TALKY_SEAT: "vh@lab" },
          stdout: "pipe", stderr: "pipe",
        });
        expect(await held.exited).toBe(0);
        expect(fs.readFileSync(log, "utf8")).toContain("post_agent");
      } finally {
        fs.rmSync(bin, { recursive: true, force: true });
      }
    });
  });

  test("ADDR-8 leave drops unread, keeps the receipt, and clears a waiter", async () => {
    await withHub(async ({ sock }) => {
      const a = await join(sock, { seat: "a@lab" });
      const b = await join(sock, { seat: "b@lab" });
      const waiting = fetch(`http://localhost/v0/wait?seat=${encodeURIComponent("b@lab")}&epoch=${b.epoch}&mode=listener&timeout=5`, { unix: sock });
      await Bun.sleep(60);
      const left = await post(sock, "/v0/leave", { seat: "b@lab", epoch: b.epoch });
      expect(left.status).toBe(200);
      expect((await waiting).status).toBe(204);
      const b2 = await join(sock, { seat: "b@lab" });
      const sent = await send(sock, "a@lab", a.epoch, "b@lab", "before-leave");
      expect((await post(sock, "/v0/leave", { seat: "b@lab", epoch: b2.epoch })).status).toBe(200);
      const rec = await (await fetch(`http://localhost/v0/receipts/${sent.messageId}`, { unix: sock })).json() as { receipts: Array<{ seat: string }> };
      expect(rec.receipts.some((r) => r.seat === "b@lab")).toBe(true);
      const again = await join(sock, { seat: "b@lab" });
      const unread = await (await fetch(`http://localhost/v0/unread?seat=${encodeURIComponent("b@lab")}&epoch=${again.epoch}`, { unix: sock })).json() as { messages: unknown[] };
      expect(unread.messages).toEqual([]);
    });
  });

  test("RCPT-4 an immediate wait marks notified and SessionEnd retires an offline wait", async () => {
    await withHub(async ({ sock }) => {
      const a = await join(sock, { seat: "na@lab" });
      const b = await join(sock, { seat: "nb@lab" });
      const sent = await send(sock, "na@lab", a.epoch, "nb@lab", "ping");
      const waited = await fetch(`http://localhost/v0/wait?seat=${encodeURIComponent("nb@lab")}&epoch=${b.epoch}&mode=listener&timeout=2`, { unix: sock });
      expect(waited.status).toBe(200);
      const rec = await (await fetch(`http://localhost/v0/receipts/${sent.messageId}`, { unix: sock })).json() as { receipts: Array<{ seat: string; notifiedAt: string | null }> };
      expect(rec.receipts.find((r) => r.seat === "nb@lab")?.notifiedAt).toBeTruthy();
      const c = await join(sock, { seat: "nc@lab" });
      const hanging = fetch(`http://localhost/v0/wait?seat=${encodeURIComponent("nc@lab")}&epoch=${c.epoch}&mode=listener&timeout=5`, { unix: sock });
      await Bun.sleep(60);
      await post(sock, "/v0/hook", undefined, `?seat=${encodeURIComponent("nc@lab")}&pid=${process.pid}&cli=claude&event=SessionEnd`);
      expect((await hanging).status).toBe(204);
      const pushed = await post(sock, "/v0/send", { seat: "na@lab", epoch: a.epoch, to: "nc@lab", text: "offline", messageId: uuidv7() });
      const body = await pushed.json() as { recipients: Array<{ push: string }> };
      expect(pushed.status).toBe(200);
      expect(body.recipients[0].push).toBe("none");
    });
  });

  test("receipt validation rejects a bad body and a retry returns recipient fields", async () => {
    await withHub(async ({ sock }) => {
      const a = await join(sock, { seat: "ra@lab" });
      const b = await join(sock, { seat: "rb@lab" });
      const id = uuidv7();
      const first = await post(sock, "/v0/send", { seat: "ra@lab", epoch: a.epoch, to: "rb@lab", text: "once", messageId: id });
      expect(first.status).toBe(200);
      const again = await post(sock, "/v0/send", { seat: "ra@lab", epoch: a.epoch, to: "rb@lab", text: "once", messageId: id });
      const retry = await again.json() as { recipients: Array<{ seat: string; state: string; since: string; source: string; away: string | null; receipt: string; push: string }>; pendingHubs?: string[] };
      expect(again.status).toBe(200);
      expect(retry.recipients[0]).toMatchObject({ seat: "rb@lab", push: "none", away: null });
      expect(retry.recipients[0].state).toBeTruthy();
      expect(retry.recipients[0].since).toBeTruthy();
      expect(retry.recipients[0].source).toBeTruthy();
      expect(["sent", "delivered", "notified", "read"]).toContain(retry.recipients[0].receipt);
      expect(retry.pendingHubs).toBeUndefined();
      for (const body of [
        { seat: "ra@lab", epoch: a.epoch, event: "nope", messageIds: [] },
        { seat: "ra@lab", epoch: a.epoch, event: "read", messageIds: "x" },
        { seat: "ra@lab", epoch: a.epoch, event: "read", messageIds: [1] },
        { seat: "ra@lab", epoch: a.epoch, event: "read", messageIds: [id], at: "yesterday" },
      ]) {
        const bad = await post(sock, "/v0/receipt", body);
        expect(bad.status).toBe(400);
        expect((await bad.json() as { error: { code: string } }).error.code).toBe("bad_request");
      }
      const ok = await post(sock, "/v0/receipt", { seat: "rb@lab", epoch: b.epoch, event: "read", messageIds: [id], at: new Date().toISOString() });
      expect(ok.status).toBe(200);
    });
  });

  test("explicit-seat takeover allows a reused pid and a rejoin keeps model while clearing hooksSeen", async () => {
    await withHub(async ({ sock }) => {
      const ancient = "1999-01-01T00:00:00.000Z";
      const first = await join(sock, { hook: true, seat: "take@lab", cli: "claude", pid: process.pid, startedAt: ancient });
      const second = await post(sock, "/v0/join", { hook: true, seat: "take@lab", cli: "claude", pid: process.pid, cwd: process.cwd(), machine: os.hostname(), joinedAt: new Date().toISOString(), startedAt: ancient });
      expect(second.status).toBe(200);
      expect((await second.json() as { seat: string }).seat).toBe(first.seat);
      const live = getProcessInfo(process.pid)?.startedAt;
      expect(live).toBeTruthy();
      await join(sock, { hook: true, seat: "live@lab", cli: "claude", pid: process.pid, startedAt: live });
      const blocked = await post(sock, "/v0/join", { hook: true, seat: "live@lab", cli: "claude", pid: process.ppid, cwd: process.cwd(), machine: os.hostname(), joinedAt: new Date().toISOString(), startedAt: live });
      expect(blocked.status).toBe(409);
      const seeded = await join(sock, { seat: "model@lab", model: "glm-5.3" });
      await post(sock, "/v0/hook", undefined, `?seat=${encodeURIComponent("model@lab")}&pid=${process.pid}&cli=claude&event=PostToolUse`);
      const who = await (await fetch(`http://localhost/v0/who?seat=${encodeURIComponent("model@lab")}`, { unix: sock })).json() as { seats: Array<{ hooksSeen?: string[] }> };
      expect(who.seats[0]?.hooksSeen).toContain("PostToolUse");
      const rejoined = await join(sock, { seat: "model@lab" });
      expect(rejoined.epoch).not.toBe(seeded.epoch);
      const row = (rejoined as { row: { model?: string; hooksSeen?: string[] } }).row;
      expect(row.model).toBe("glm-5.3");
      expect(row.hooksSeen).toEqual([]);
    });
  });

  test("lost notices stay off non-turn hooks and peer rename, backoff, and dial keep their contracts", async () => {
    await withHub(async ({ sock, hub }) => {
      const peers = (hub as unknown as { peers: any; db: any }).peers;
      const db = (hub as unknown as { db: any }).db;
      peers.st.lost.set("s:claude:gone-session", { text: "talky: gone@lab is on the other machine", cli: "claude" });
      const note = await post(sock, "/v0/hook", undefined, "?session=gone-session&cli=claude&event=Notification");
      expect(note.status).toBe(204);
      expect(await note.text()).toBe("");
      const started = await post(sock, "/v0/hook", undefined, "?session=gone-session&cli=claude&event=SessionStart");
      expect(started.status).toBe(204);
      expect(await started.text()).toBe("");
      const stop = await post(sock, "/v0/hook", undefined, "?session=gone-session&cli=claude&event=Stop");
      expect(stop.status).toBe(200);
      expect(await stop.text()).toContain("gone@lab is on the other machine");
      const again = await post(sock, "/v0/hook", undefined, "?session=gone-session&cli=claude&event=Stop");
      expect(again.status).toBe(204);
      peers.st.lost.set("s:grok:grok-session", { text: "talky: grok@lab is on the other machine", cli: "grok" });
      const passive = await post(sock, "/v0/hook", undefined, "?session=grok-session&cli=auto&event=UserPromptSubmit");
      expect(passive.status).toBe(204);
      expect(peers.st.lost.has("s:grok:grok-session")).toBe(true);
      const postTool = await post(sock, "/v0/hook", undefined, "?session=grok-session&cli=auto&event=PostToolUse");
      expect(postTool.status).toBe(204);
      expect(peers.st.lost.has("s:grok:grok-session")).toBe(true);
      const grokStop = await post(sock, "/v0/hook", undefined, "?session=grok-session&cli=auto&event=Stop");
      expect(grokStop.status).toBe(200);
      expect(await grokStop.text()).toContain("grok@lab is on the other machine");
      expect(peers.st.lost.has("s:grok:grok-session")).toBe(false);
      peers.st.lost.set("s:agy:agy-session", { text: "talky: agy@lab is on the other machine", cli: "agy" });
      const agyStop = await post(sock, "/v0/hook", undefined, "?session=agy-session&cli=auto&event=Stop");
      expect(agyStop.status).toBe(200);
      expect((await agyStop.json() as { decision?: string }).decision).toBe("continue");
      expect(peers.st.lost.has("s:agy:agy-session")).toBe(false);

      const base = { seat: "a@lab", state: "idle", since: "2020-01-01T00:00:00.000Z", source: "none", presenceN: 0, wake: "none", epoch: 1, groups: ["@lab"], cli: "agent", cwd: "/", joinedAt: "2020-01-01T00:00:00.000Z", via: "join" };
      expect(peers.rowOk(base)).toBe(true);
      expect(peers.rowOk({ ...base, joinedAt: "yesterday" })).toBe(false);
      expect(peers.rowOk({ ...base, state: "sleeping" })).toBe(false);
      expect(peers.rowOk({ ...base, source: "link", model: "m" })).toBe(false);
      expect(peers.rowOk({ ...base, away: "x".repeat(5000) })).toBe(false);
      expect(peers.rowOk({ ...base, pid: {} })).toBe(false);
      expect(peers.rowOk({ ...base, pid: -1 })).toBe(false);
      expect(peers.rowOk({ ...base, pid: 0 })).toBe(true);
      expect(peers.rowOk({ ...base, epoch: 0 })).toBe(false);
      expect(peers.rowOk({ ...base, epoch: 2 })).toBe(true);
      expect(peers.rowOk({ ...base, presenceN: -1 })).toBe(false);
      expect(peers.rowOk({ ...base, presenceN: 0 })).toBe(true);
      expect(peers.rowOk({ ...base, wake: "nope" })).toBe(false);
      expect(peers.rowOk({ ...base, wake: "hold" })).toBe(true);
      expect(peers.rowOk({ ...base, lastSeen: "yesterday" })).toBe(false);
      expect(peers.rowOk({ ...base, since: {} })).toBe(false);
      expect(peers.rowOk({ ...base, lastSeen: "2020-01-01T00:00:00.000Z", since: "2020-01-01T00:00:00.000Z" })).toBe(true);
      const conn = { id: "c", role: "accept", host: null, peerId: "remote-hub", peerName: "r", closed: false, helloSent: true, helloDone: true, scanning: false, lastRx: Date.now(), buf: [] as string[], snap: null };
      peers.onTopic({ ...conn }, { group: "@lab", topic: "hi", updatedAt: "nope" });
      expect(db.getTopic("@lab")).toBeNull();
      peers.onTopic(conn, { hubId: crypto.randomUUID(), group: "@lab", topic: "hi", updatedAt: "2020-01-01T00:00:00.000Z" });
      expect(db.getTopic("@lab")).toBe("hi");
      const badId = uuidv7();
      peers.queueN(conn, { type: "message", fromHubId: conn.peerId, n: 1, message: { messageId: badId, from: "a@lab", to: "b@lab", text: "hi", contextId: { no: true }, sentAt: new Date().toISOString(), replyTo: null } });
      expect(db.getMessage(badId)).toBeNull();
      expect(JSON.parse(conn.buf.at(-2) || "{}").code).toBe("bad_request");
      peers.queueN(conn, { type: "message", fromHubId: conn.peerId, n: 2, message: { messageId: uuidv7(), from: "a@lab", to: "b@lab", text: "hi", sentAt: "nope", replyTo: "z".repeat(200) } });
      expect(JSON.parse(conn.buf.at(-2) || "{}").code).toBe("bad_request");
      expect(() => peers.onRow({ ...conn }, { row: { ...base, seat: "obj@lab", pid: {}, ownerHub: conn.peerId } })).not.toThrow();
      expect(db.getSeat("obj@lab")).toBeNull();
      const movedId = uuidv7();
      peers.queueN(conn, { v: 0, type: "recipients", n: 3, messageId: {}, seats: ["a@lab"] });
      peers.queueN(conn, { v: 0, type: "receipt", n: 4, messageId: uuidv7(), seat: "a@lab", event: "read", at: "yesterday" });
      peers.queueN(conn, { v: 0, type: "message", fromHubId: conn.peerId, n: 5, message: { messageId: movedId, from: "a@lab", to: "b@lab", text: "x", sentAt: new Date().toISOString(), replyTo: null }, moved: { seat: "not a seat", receipt: { sentAt: "nope" } } });
      expect(conn.buf.some((line: string) => JSON.parse(line).code === "bad_request")).toBe(true);
      expect(peers.inAck(conn.peerId)).toBe(5);
      expect(db.getMessage(movedId)).toBeNull();

      const dial = { id: "d1", role: "dial", host: "box.example", peerId: "", closed: false, scanning: false, helloSent: false, helloDone: false, lastRx: Date.now(), buf: [] as string[], snap: null };
      peers.st.conns.set(dial.id, dial);
      peers.close(dial, "hold");
      expect(peers.st.retryAt.get("box.example")).toBeGreaterThan(Date.now() - 1000);
      const copied = { seat: "copied@lab", cli: "agent", cwd: "/", joinedAt: "2020-01-01T00:00:00.000Z", groups: ["@lab"], state: "working", source: "hook", epoch: 1 };
      peers.saveCopy({ ...copied, ownerHub: "peer-hold" });
      const held = { id: "d-hold", role: "accept", host: "held.example", peerId: "peer-hold", closed: false, scanning: false, helloSent: true, helloDone: true, lastRx: Date.now(), buf: [] as string[], snap: null };
      peers.st.conns.set(held.id, held);
      peers.close(held, "hold");
      expect(db.getSeat("copied@lab")?.state).toBe("offline");
      peers.saveCopy({ ...copied, seat: "copied2@lab", ownerHub: "peer-over" });
      const over = { ...held, id: "d-over", host: "over.example", peerId: "peer-over", closed: false };
      peers.st.conns.set(over.id, over);
      peers.close(over, "oversize");
      expect(db.getSeat("copied2@lab")?.state).toBe("offline");
      peers.st.backoff.set("ack.example", 4000);
      const hello = { id: "d-hello", role: "dial", host: "ack.example", peerId: "", closed: false, helloSent: false, helloDone: false, scanning: false, lastRx: Date.now(), buf: [] as string[], snap: null };
      peers.st.conns.set(hello.id, hello);
      peers.onHello(hello, { v: 0, type: "hello", protocol: 0, numberingEpoch: "0", hubId: crypto.randomUUID(), hubName: "other" });
      expect(peers.st.backoff.get("ack.example")).toBe(4000);
      peers.apply(hello, { v: 0, type: "ack", n: 0 });
      expect(peers.st.backoff.get("ack.example")).toBe(4000);
      db.prep(`INSERT INTO links (host, cmd_json, active) VALUES ('passive.example', '[]', 0)`).run();
      db.prep(`INSERT INTO links (host, cmd_json, active) VALUES ('dial.example', ?, 1)`).run(JSON.stringify(["ssh", "box"]));
      const links = peers.links().links as Array<{ host: string; dial: boolean }>;
      expect(links.find((l) => l.host === "passive.example")?.dial).toBe(false);
      expect(links.find((l) => l.host === "dial.example")?.dial).toBe(true);

      const derived = await join(sock, { hook: true, cli: "claude", cwd: "/work/lab", session: "s-ren", pid: process.pid });
      const from = await join(sock, { seat: "from@lab" });
      expect((await post(sock, "/v0/groups/join", { seat: derived.seat, epoch: derived.epoch, group: "@extra" })).status).toBe(200);
      const sent = await send(sock, "from@lab", from.epoch, derived.seat, "move-me");
      const parts = derived.seat.split("@");
      const prior = `${parts[0].replace(/-\d+$/, "")}-2@${parts[1]}`;
      const next = prior.replace("-2@", "-3@");
      const stamped = new Date().toISOString();
      db.prep(`INSERT INTO receipts (message_id, seat, seq, sent_at, read_at, dropped,hub_id) VALUES (?, ?, ?, ?, ?, 1,?)`).run(sent.messageId, prior, sent.seq, stamped, stamped, peers.hubId);
      const prevReceipt = db.onReceipt;
      const seen: string[] = [];
      db.onReceipt = (_id: string, seat: string, event: string) => { seen.push(`${event}:${seat}`); };
      db.markDelivered(sent.messageId, "ghost@lab", stamped);
      db.markNotified(sent.messageId, "ghost@lab", stamped);
      db.markRead(sent.messageId, "ghost@lab", stamped);
      expect(seen).toEqual([]);
      db.markNotified(sent.messageId, derived.seat, stamped);
      expect(seen).toEqual([`notified:${derived.seat}`]);
      db.onReceipt = prevReceipt;
      peers.lose(derived.seat, "other");
      const moved = db.getSeat(next);
      expect(moved?.groups).toContain("@extra");
      expect(moved?.groups).toContain(`@${parts[1]}`);
      expect(db.getSeat(derived.seat)).toBeNull();
      expect(db.getUnreadForSeat(next).some((m: { text: string }) => m.text === "move-me")).toBe(true);
      expect(db.getUnreadForSeat(derived.seat)).toEqual([]);
      const migrated = db.prep(`SELECT seat, dropped, read_at AS readAt FROM receipts WHERE message_id=?`).all(sent.messageId) as Array<{ seat: string; dropped: number; readAt: string | null }>;
      expect(migrated).toHaveLength(2);
      expect(migrated).toContainEqual({ seat: derived.seat, dropped: 0, readAt: null });
      expect(migrated).toContainEqual({ seat: prior, dropped: 1, readAt: stamped });
    });
  });

  test("a missing perl with no bun prints one diagnostic and a working transport stays quiet", async () => {
    await withHub(async ({ home }) => {
      const diag = "talky: perl and bun unavailable\n";
      const run = async (args: string[], pathEnv: string) => {
        const env = { ...process.env, TALKYAI_HOME: home, HOME: home, PATH: pathEnv, TALKY_SEAT: "alice@lab" };
        delete env.TALKY_BUN;
        const proc = Bun.spawn([hookPath, ...args], {
          env,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        return { code: await proc.exited, stdout, stderr };
      };
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "talky-c001-bin-"));
      try {
        const missing = await run(["hook", "Stop", "--cli", "claude", "--bun", path.join(bin, "no-such-bun")], bin);
        expect(missing.code).toBe(0);
        expect(missing.stdout).toBe("");
        expect(missing.stderr).toBe(diag);
        const fell = await run(["hook", "Stop", "--cli", "claude", "--bun", process.execPath], bin);
        expect(fell.code).toBe(0);
        expect(fell.stdout).toBe("");
        expect(fell.stderr).toBe("");
        const quiet = await run(["hook", "Stop", "--cli", "claude"], process.env.PATH || "");
        expect(quiet.code).toBe(0);
        expect(quiet.stdout).toBe("");
        expect(quiet.stderr).toBe("");
      } finally {
        fs.rmSync(bin, { recursive: true, force: true });
      }
    });
  });

  test("perl delivers unread, a closed stdout does not mark it read, and shadowed perl uses bun", async () => {
    await withHub(async ({ home, sock }) => {
      const sleeper = Bun.spawn(["sleep", "120"], { stdout: "ignore", stderr: "ignore" });
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "talky-c001-noperl-"));
      try {
        const ann = await join(sock, { seat: "ann@lab", cli: "claude", pid: sleeper.pid });
        await join(sock, { seat: "bob@lab", cli: "claude", pid: process.pid });
        const readAt = async (id: string) => {
          const body = await (await fetch(`http://localhost/v0/receipts/${id}`, { unix: sock })).json() as { receipts: Array<{ seat: string; readAt: string | null }> };
          return body.receipts.find((row) => row.seat === "bob@lab")?.readAt ?? null;
        };
        const env = { ...process.env, TALKYAI_HOME: home, HOME: home, TALKY_SEAT: "bob@lab" };
        delete env.TALKY_BUN;
        delete env.TALKY_HOLD;
        const ping = await send(sock, ann.seat, ann.epoch, "bob@lab", "perl-ping");
        const perl = Bun.spawn([hookPath, "hook", "UserPromptSubmit", "--cli", "claude", "--bun", process.execPath], {
          env, stdout: "pipe", stderr: "pipe",
        });
        const [perlOut, perlErr] = await Promise.all([new Response(perl.stdout).text(), new Response(perl.stderr).text()]);
        expect(await perl.exited).toBe(0);
        expect(perlErr).toBe("");
        expect(perlOut).toContain("perl-ping");
        expect(await readAt(ping.messageId)).toBeTruthy();

        const epipe = await send(sock, ann.seat, ann.epoch, "bob@lab", "epipe-ping");
        const closedOut = Bun.spawn(["/bin/sh", "-c", 'exec 1>&-; exec "$0" "$@"', hookPath, "hook", "UserPromptSubmit", "--cli", "claude", "--bun", process.execPath], {
          env, stdout: "ignore", stderr: "pipe",
        });
        const closedErr = await new Response(closedOut.stderr).text();
        expect(await closedOut.exited).toBe(0);
        expect(closedErr).toBe("");
        expect(await readAt(epipe.messageId)).toBeNull();

        const again = await send(sock, ann.seat, ann.epoch, "bob@lab", "bun-ping");
        const viaBun = Bun.spawn([hookPath, "hook", "PostToolUse", "--cli", "claude", "--bun", process.execPath], {
          env: { ...env, PATH: `${bin}:/bin` }, stdout: "pipe", stderr: "pipe",
        });
        const [bunOut, bunErr] = await Promise.all([new Response(viaBun.stdout).text(), new Response(viaBun.stderr).text()]);
        expect(await viaBun.exited).toBe(0);
        expect(bunErr).toBe("");
        expect(bunOut).toContain("bun-ping");
        expect(await readAt(again.messageId)).toBeTruthy();
      } finally {
        sleeper.kill();
        fs.rmSync(bin, { recursive: true, force: true });
      }
    });
  });

  test("a non-HTTP hook answer on the fast path falls back to bun", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-c001-raw-"));
    const sock = path.join(home, "hub.sock");
    let n = 0;
    const server = net.createServer((socket) => {
      n += 1;
      const which = n;
      socket.on("error", () => {});
      socket.on("data", () => {
        if (which === 1) socket.end("NOPE\n");
        else socket.end("HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      });
    });
    await new Promise((resolve) => { server.listen(sock, () => resolve(undefined)); });
    try {
      const proc = Bun.spawn([hookPath, "hook", "UserPromptSubmit", "--cli", "claude", "--bun", process.execPath], {
        env: { ...process.env, TALKYAI_HOME: home, TALKY_SEAT: "alice@lab" },
        stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code).toBe(0);
      expect(stdout).toBe("");
      expect(stderr).toBe("");
      expect(n).toBe(2);
    } finally {
      server.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("a stale --bun falls through to a working bun and delivers the hook", async () => {
    await withHub(async ({ home, sock }) => {
      const sleeper = Bun.spawn(["sleep", "120"], { stdout: "ignore", stderr: "ignore" });
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "talky-c001-stale-bun-"));
      try {
        const ann = await join(sock, { seat: "ann@lab", cli: "claude", pid: sleeper.pid });
        await join(sock, { seat: "bob@lab", cli: "claude", pid: process.pid });
        await send(sock, ann.seat, ann.epoch, "bob@lab", "stale-bun-ping");
        const base = {
          ...process.env,
          TALKYAI_HOME: home,
          HOME: home,
          PATH: `${bin}:/bin`,
          TALKY_SEAT: "bob@lab",
        };
        delete base.TALKY_HOLD;
        const viaEnv = Bun.spawn([hookPath, "hook", "UserPromptSubmit", "--cli", "claude", "--bun", path.join(bin, "no-such-bun")], {
          env: { ...base, TALKY_BUN: process.execPath },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [envOut, envErr] = await Promise.all([new Response(viaEnv.stdout).text(), new Response(viaEnv.stderr).text()]);
        expect(await viaEnv.exited).toBe(0);
        expect(envErr).toBe("");
        expect(envOut).toContain("stale-bun-ping");

        fs.symlinkSync(process.execPath, path.join(bin, "bun"));
        await send(sock, ann.seat, ann.epoch, "bob@lab", "path-bun-ping");
        const viaPath = { ...base };
        delete viaPath.TALKY_BUN;
        const pathProc = Bun.spawn([hookPath, "hook", "UserPromptSubmit", "--cli", "claude", "--bun", path.join(bin, "no-such-bun")], {
          env: viaPath,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [pathOut, pathErr] = await Promise.all([new Response(pathProc.stdout).text(), new Response(pathProc.stderr).text()]);
        expect(await pathProc.exited).toBe(0);
        expect(pathErr).toBe("");
        expect(pathOut).toContain("path-bun-ping");
      } finally {
        sleeper.kill();
        fs.rmSync(bin, { recursive: true, force: true });
      }
    });
  });

  test("a dial read error emits internal, skips the ack, and the retry delivers", async () => {
    const prevAllow = process.env.TALKY_ALLOW_LINK_CMD;
    const prevBack = process.env.TALKY_PEER_BACKOFF_MS;
    process.env.TALKY_ALLOW_LINK_CMD = "1";
    process.env.TALKY_PEER_BACKOFF_MS = "200";
    const rejections: unknown[] = [];
    const onReject = (reason: unknown) => { rejections.push(reason); };
    process.on("unhandledRejection", onReject);
    try {
      await withHub(async ({ home, sock, hub }) => {
        const ann = await join(sock, { seat: "ann@lab" });
        const peers = (hub as unknown as { peers: { db: { insertMessage: (...args: unknown[]) => unknown; getMessage: (id: string) => { text?: string } | null }; emit: (c: unknown, obj: { type?: string; code?: string; n?: number; message?: string }) => unknown; st: { conns: Map<string, { host: string | null; closed: boolean }> } } }).peers;
        const frames: Array<{ type?: string; code?: string; n?: number; message?: string }> = [];
        const origInsert = peers.db.insertMessage.bind(peers.db);
        const origEmit = peers.emit.bind(peers);
        let armed = true;
        peers.db.insertMessage = (...args: unknown[]) => {
          if (armed) { armed = false; throw new Error("disk"); }
          return origInsert(...args);
        };
        peers.emit = (c, obj) => { frames.push(obj); return origEmit(c, obj); };
        const script = path.join(home, "far.js");
        const peer = crypto.randomUUID();
        const messageId = uuidv7();
        fs.writeFileSync(script, [
          "const hubId = process.argv[2];",
          "const messageId = process.argv[3];",
          "const dec = new TextDecoder();",
          "let buf = \"\";",
          "let sent = false;",
          "process.stdin.on(\"data\", (chunk) => {",
          "  buf += dec.decode(chunk, { stream: true });",
          "  for (;;) {",
          "    const i = buf.indexOf(String.fromCharCode(10));",
          "    if (i < 0) break;",
          "    const line = buf.slice(0, i);",
          "    buf = buf.slice(i + 1);",
          "    let frame;",
          "    try { frame = JSON.parse(line); } catch { continue; }",
          "    if (frame.type === \"hello\" && !sent) {",
          "      sent = true;",
          "      const sentAt = new Date().toISOString();",
          "      const nl = String.fromCharCode(10);",
          "      process.stdout.write(JSON.stringify({ v: 0, type: \"hello\", protocol: 0, numberingEpoch: \"0\", hubId, hubName: \"far\" }) + nl);",
          "      process.stdout.write(JSON.stringify({ v: 0, type: \"ack\", n: 0 }) + nl);",
          "      process.stdout.write(JSON.stringify({ v: 0, type: \"message\", n: 1, fromHubId: hubId, message: { messageId, contextId: messageId, kind: \"message\", from: \"pat@far\", to: \"ann@lab\", text: \"retry-me\", sentAt, replyTo: null } }) + nl);",
          "    }",
          "  }",
          "});",
          "setTimeout(() => {}, 20000);",
          "",
        ].join("\n"));
        try {
          const link = await post(sock, "/v0/links", { host: "far.example", cmd: [process.execPath, script, peer, messageId] });
          expect(link.status).toBe(200);
          const mark = Date.now();
          let error: { type?: string; code?: string; message?: string; n?: number } | undefined;
          while (Date.now() - mark < 2000) {
            error = frames.find((f) => f.type === "error" && f.code === "internal");
            if (error) break;
            await Bun.sleep(20);
          }
          expect(error?.message).toBe("disk");
          expect(Date.now() - mark).toBeLessThan(2000);
          expect(error?.n).toBeUndefined();
          expect(frames.some((f) => f.type === "ack" && Number(f.n) >= 1)).toBe(false);
          expect([...peers.st.conns.values()].some((c) => !c.closed && c.host === "far.example")).toBe(false);
          expect(rejections).toEqual([]);
          let delivered = false;
          const deadline = Date.now() + 8000;
          while (Date.now() < deadline) {
            const unread = await (await fetch(`http://localhost/v0/unread?seat=${encodeURIComponent("ann@lab")}&epoch=${ann.epoch}`, { unix: sock })).json() as { messages?: Array<{ messageId: string; text: string }> };
            if (unread.messages?.some((m) => m.messageId === messageId && m.text === "retry-me")) { delivered = true; break; }
            await Bun.sleep(40);
          }
          expect(delivered).toBe(true);
          expect(frames.some((f) => f.type === "ack" && Number(f.n) >= 1)).toBe(true);
          expect(rejections).toEqual([]);
        } finally {
          peers.db.insertMessage = origInsert;
          peers.emit = origEmit;
        }
      });
    } finally {
      process.off("unhandledRejection", onReject);
      if (prevAllow === undefined) delete process.env.TALKY_ALLOW_LINK_CMD;
      else process.env.TALKY_ALLOW_LINK_CMD = prevAllow;
      if (prevBack === undefined) delete process.env.TALKY_PEER_BACKOFF_MS;
      else process.env.TALKY_PEER_BACKOFF_MS = prevBack;
    }
  }, 15000);

  test("a persistent read and touch failure still closes the dial and clears its timer", async () => {
    const prevAllow = process.env.TALKY_ALLOW_LINK_CMD;
    const prevBack = process.env.TALKY_PEER_BACKOFF_MS;
    process.env.TALKY_ALLOW_LINK_CMD = "1";
    process.env.TALKY_PEER_BACKOFF_MS = "30000";
    const rejections: unknown[] = [];
    const onReject = (reason: unknown) => { rejections.push(reason); };
    process.on("unhandledRejection", onReject);
    try {
      await withHub(async ({ home, sock, hub }) => {
        const ann = await join(sock, { seat: "ann@lab" });
        expect(ann.seat).toBe("ann@lab");
        const peers = (hub as any).peers;
        const frames: Array<{ type?: string }> = [];
        const origEmit = peers.emit.bind(peers);
        peers.emit = (c: unknown, obj: { type?: string }) => { frames.push(obj); return origEmit(c, obj); };
        const script = path.join(home, "far.js");
        const goFile = path.join(home, "go");
        const peer = crypto.randomUUID();
        const messageId = uuidv7();
        const host = "far.example";
        fs.writeFileSync(script, [
          "const hubId = process.argv[2];",
          "const messageId = process.argv[3];",
          "const goFile = process.argv[4];",
          "const dec = new TextDecoder();",
          "const nl = String.fromCharCode(10);",
          "let buf = \"\";",
          "let hellod = false;",
          "let sent = false;",
          "const send = () => {",
          "  const sentAt = new Date().toISOString();",
          "  process.stdout.write(JSON.stringify({ v: 0, type: \"message\", n: 1, fromHubId: hubId, message: { messageId, contextId: messageId, kind: \"message\", from: \"pat@far\", to: \"ann@lab\", text: \"boom\", sentAt, replyTo: null } }) + nl);",
          "};",
          "process.stdin.on(\"data\", (chunk) => {",
          "  buf += dec.decode(chunk, { stream: true });",
          "  for (;;) {",
          "    const i = buf.indexOf(nl);",
          "    if (i < 0) break;",
          "    const line = buf.slice(0, i);",
          "    buf = buf.slice(i + 1);",
          "    let frame;",
          "    try { frame = JSON.parse(line); } catch { continue; }",
          "    if (frame.type === \"hello\" && !hellod) {",
          "      hellod = true;",
          "      process.stdout.write(JSON.stringify({ v: 0, type: \"hello\", protocol: 0, numberingEpoch: \"0\", hubId, hubName: \"far\" }) + nl);",
          "      process.stdout.write(JSON.stringify({ v: 0, type: \"ack\", n: 0 }) + nl);",
          "    }",
          "  }",
          "});",
          "setInterval(() => {",
          "  if (sent) return;",
          "  Bun.file(goFile).exists().then((ok) => { if (!ok || sent) return; sent = true; send(); });",
          "}, 20);",
          "setTimeout(() => {}, 20000);",
          "",
        ].join("\n"));
        const origInsert = peers.db.insertMessage.bind(peers.db);
        const origTouch = peers.touch.bind(peers);
        const origDown = peers.markDown.bind(peers);
        const origClear = peers.clearTimer.bind(peers);
        try {
          const link = await post(sock, "/v0/links", { host, cmd: [process.execPath, script, peer, messageId, goFile] });
          expect(link.status).toBe(200);
          const readyAt = Date.now();
          let conn: { id: string; closed: boolean; host: string | null } | undefined;
          while (Date.now() - readyAt < 3000) {
            conn = [...peers.st.conns.values()].find((c: { host: string | null; closed: boolean }) => c.host === host && !c.closed);
            if (conn && frames.some((f) => f.type === "ack")) break;
            await Bun.sleep(20);
          }
          expect(conn?.closed).toBe(false);
          const before = peers.st.timers.get(`h:${host}`);
          expect(before).toBeTruthy();
          let cleared = 0;
          peers.clearTimer = (c: { id: string }) => { cleared += 1; return origClear(c); };
          peers.db.insertMessage = () => { throw new Error("disk"); };
          peers.touch = () => { throw new Error("disk"); };
          peers.markDown = () => { throw new Error("disk"); };
          fs.writeFileSync(goFile, "1");
          const mark = Date.now();
          while (Date.now() - mark < 2000) {
            if (conn!.closed && !peers.st.conns.has(conn!.id)) break;
            await Bun.sleep(15);
          }
          expect(conn!.closed).toBe(true);
          expect(peers.st.conns.has(conn!.id)).toBe(false);
          expect(Date.now() - mark).toBeLessThan(2000);
          expect(cleared).toBeGreaterThan(0);
          expect([...peers.st.timers.keys()].some((key: string) => key === `c:${conn!.id}`)).toBe(false);
          expect(peers.st.timers.get(`h:${host}`)).toBeTruthy();
          expect(peers.st.timers.get(`h:${host}`)).not.toBe(before);
          expect((peers.st.retryAt.get(host) || 0) > Date.now()).toBe(true);
          expect(rejections).toEqual([]);
        } finally {
          peers.db.insertMessage = origInsert;
          peers.touch = origTouch;
          peers.markDown = origDown;
          peers.clearTimer = origClear;
          peers.emit = origEmit;
        }
      });
    } finally {
      process.off("unhandledRejection", onReject);
      if (prevAllow === undefined) delete process.env.TALKY_ALLOW_LINK_CMD;
      else process.env.TALKY_ALLOW_LINK_CMD = prevAllow;
      if (prevBack === undefined) delete process.env.TALKY_PEER_BACKOFF_MS;
      else process.env.TALKY_PEER_BACKOFF_MS = prevBack;
    }
  }, 15000);
});
