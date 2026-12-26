import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const cliPath = path.resolve(import.meta.dir, "../src/cli.ts");
const hookPath = path.resolve(import.meta.dir, "../hooks/talky");

async function cli(home: string, args: string[], timeout = 1_000) {
  const proc = Bun.spawn([process.execPath, cliPath, ...args], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, TALKYAI_HOME: home },
  });
  const stdout = new Response(proc.stdout).text(), stderr = new Response(proc.stderr).text();
  const code = await Promise.race([proc.exited, Bun.sleep(timeout).then(() => null)]);
  if (code === null) {
    proc.kill();
    await proc.exited;
    throw new Error(`CLI timed out: ${args.join(" ")}`);
  }
  return { stdout: await stdout, stderr: await stderr, code };
}

describe("CLI hardening", () => {
  test("presence lists all seats and filters one seat through a live hub", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-presence-cli-"));
    const sock = path.join(home, "hub.sock");
    const hub = Bun.spawn([process.execPath, cliPath, "hub"], {
      stdout: "ignore", stderr: "ignore", env: { ...process.env, TALKYAI_HOME: home },
    });
    try {
      const deadline = Date.now() + 5_000;
      while (true) {
        try { if ((await fetch("http://localhost/v0/health", { unix: sock } as RequestInit)).ok) break; } catch {}
        if (Date.now() >= deadline) throw new Error("hub did not start");
        await Bun.sleep(10);
      }
      const joinedAt = new Date().toISOString();
      const joined = await fetch("http://localhost/v0/join", {
        method: "POST", unix: sock, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seat: "hardening@lab", cli: "claude", machine: os.hostname(), pid: process.pid, cwd: process.cwd(), joinedAt }),
      } as RequestInit);
      expect(joined.ok).toBe(true);
      const since = (await joined.json()).row.joinedAt as string;
      const all = await cli(home, ["presence"]);
      const one = await cli(home, ["presence", "hardening@lab"]);
      expect(all.code).toBe(0);
      expect(all.stdout).toContain(`hardening@lab  unknown since ${since} (none)`);
      expect(one).toEqual({ stdout: all.stdout, stderr: "", code: 0 });
    } finally {
      hub.kill();
      await hub.exited;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("hook suppresses non-200 bodies and does not mark them shown", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-hook-status-"));
    const paths: string[] = [];
    const server = Bun.serve({
      unix: path.join(home, "hub.sock"),
      fetch(req) {
        paths.push(new URL(req.url).pathname);
        return Response.json({ error: "do not print" }, { status: 500 });
      },
    });
    try {
      const proc = Bun.spawn([hookPath, "hook", "UserPromptSubmit", "--cli", "claude"], {
        stdout: "pipe", stderr: "pipe", env: { ...process.env, TALKYAI_HOME: home, TALKY_SEAT: "hardening@lab" },
      });
      const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      expect(code).toBe(0);
      expect(stdout).toBe("");
      expect(paths).toEqual(["/v0/hook"]);
    } finally {
      server.stop(true);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("send parsing and passive link display fail closed", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-cli-flags-"));
    let receiptHits = 0;
    const server = Bun.serve({
      unix: path.join(home, "hub.sock"),
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v0/health") return Response.json({ ok: true });
        if (url.pathname === "/v0/whoami") return Response.json({ seat: "sender@lab", epoch: 1 });
        if (url.pathname === "/v0/send") return Response.json({ messageId: "m-wait-zero", recipients: [] });
        if (url.pathname === "/v0/receipts/m-wait-zero") {
          receiptHits++;
          return Response.json({ receipts: [{ readAt: null }], waitingFor: [] });
        }
        if (url.pathname === "/v0/links") return Response.json({
          hubId: "local", hubName: "local", links: [{ host: "peer:remote", active: true, connected: false, dial: false }],
        });
        return Response.json({ error: "missing" }, { status: 404 });
      },
    });
    try {
      const sent = await cli(home, ["send", "--wait=0", "receiver@lab", "hello"]);
      expect(sent.code).toBe(0);
      expect(receiptHits).toBe(0);
      expect((await cli(home, ["send", "--wait=-1", "receiver@lab", "hello"]))).toMatchObject({ code: 1 });
      expect((await cli(home, ["send", "--bad", "receiver@lab", "hello"]))).toMatchObject({ code: 1 });
      expect((await cli(home, ["send", "--", "receiver@lab", "-hello"]))).toMatchObject({ code: 0 });
      expect((await cli(home, ["join", "--bad"]))).toMatchObject({ code: 1 });
      const links = await cli(home, ["links"]);
      expect(links.code).toBe(0);
      expect(links.stdout).toContain("peer:remote");
      expect(links.stdout).toContain("state=disconnected");
    } finally {
      server.stop(true);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
