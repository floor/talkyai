import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { deriveGroup, TalkyHub } from "../../src/delivery/hub.ts";
import { getProcessInfo } from "../../src/shared/proc.ts";

const DEAD_PID = 4194303;

describe("M2 Step 4: DISC-3..9, DISC-11, DISC-12, BUD-20", () => {
  let home: string;
  let sock: string;
  let hub: TalkyHub;

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-m2-s4-"));
    process.env.TALKYAI_HOME = home;
    sock = path.join(home, "hub.sock");
    hub = new TalkyHub();
    await hub.start();
  });

  afterAll(() => {
    hub.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  test("DISC-5: deriveGroup reduction and fallbacks", () => {
    expect(deriveGroup("/tmp/Talky AI.v2")).toBe("talky-ai-v2");
    expect(deriveGroup("/tmp/123---")).toBe("here");
    expect(deriveGroup("/tmp/system")).toBe("here");
    expect(deriveGroup("/tmp/" + "a".repeat(40))).toBe("a".repeat(32));
  });

  test("DISC-4: hook join with given seat refuses live process and invalid seat", async () => {
    const rBad = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hook: true,
        seat: "Bad--Seat",
        cli: "claude", cliVersion: "2.1.348",
        pid: process.pid,
        cwd: "/tmp/proj",
        joinedAt: new Date().toISOString(),
      }),
    });
    expect(rBad.status).toBe(400);

    const r1 = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hook: true,
        seat: "given@m2",
        cli: "claude", cliVersion: "2.1.348",
        pid: process.pid,
        cwd: "/tmp/proj",
        joinedAt: new Date().toISOString(),
      }),
    });
    expect(r1.status).toBe(200);
    const d1 = (await r1.json()) as { row: { via: string } };
    expect(d1.row.via).toBe("seat");

    // Second hook with same given seat while process is alive -> refused 409
    const r2 = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hook: true,
        seat: "given@m2",
        cli: "claude", cliVersion: "2.1.348",
        pid: process.ppid,
        cwd: "/tmp/proj",
        joinedAt: new Date().toISOString(),
      }),
    });
    expect(r2.status).toBe(409);
  });

  test("DISC-6, DISC-7, DISC-9: derived address, suffixing, session resume, takeover, and first-hook notice", async () => {
    // First live derived session in /tmp/AlphaProj
    const r1 = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hook: true,
        cli: "claude", cliVersion: "2.1.348",
        pid: process.pid,
        session: "s-alpha-1", startedAt: getProcessInfo(process.pid)?.startedAt,
        cwd: "/tmp/AlphaProj",
        joinedAt: new Date().toISOString(),
      }),
    });
    expect(r1.status).toBe(200);
    const d1 = (await r1.json()) as { seat: string; row: { via: string } };
    expect(d1.seat).toBe("claude@alphaproj");
    expect(d1.row.via).toBe("derived");

    // First hook output entering turn gets DISC-9 line with NO Talky-Through header
    const h1 = await fetch("http://localhost/v0/hook?seat=claude%40alphaproj&pid=" + process.pid + "&cli=claude&event=UserPromptSubmit", {
      method: "POST",
      unix: sock,
    });
    expect(h1.status).toBe(200);
    expect(h1.headers.get("Talky-Through")).toBeNull();
    expect(await h1.text()).toContain("talky: joined as claude@alphaproj");

    // Second hook has no pending notice -> 204
    const h2 = await fetch("http://localhost/v0/hook?seat=claude%40alphaproj&pid=" + process.pid + "&cli=claude&event=PostToolUse", {
      method: "POST",
      unix: sock,
    });
    expect(h2.status).toBe(204);

    // Second live session in same folder gets claude-2@alphaproj; dead pid can be taken over
    const r2 = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hook: true,
        cli: "claude", cliVersion: "2.1.348",
        pid: DEAD_PID,
        session: "s-alpha-2",
        cwd: "/tmp/AlphaProj",
        joinedAt: new Date().toISOString(),
      }),
    });
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as { seat: string }).seat).toBe("claude-2@alphaproj");

    // Session s-alpha-1 resuming gets claude@alphaproj back (DISC-6 first step)
    const rResume = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hook: true,
        cli: "claude", cliVersion: "2.1.348",
        pid: process.pid,
        session: "s-alpha-1", startedAt: getProcessInfo(process.pid)?.startedAt,
        cwd: "/tmp/AlphaProj",
        joinedAt: new Date().toISOString(),
      }),
    });
    expect(((await rResume.json()) as { seat: string }).seat).toBe("claude@alphaproj");

    // New session with dead claude-2@alphaproj takes it over (DISC-7) and mentions takeover in DISC-9
    const rTakeover = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hook: true,
        cli: "claude", cliVersion: "2.1.348",
        pid: process.ppid,
        session: "s-alpha-3",
        cwd: "/tmp/AlphaProj",
        joinedAt: new Date().toISOString(),
      }),
    });
    expect(((await rTakeover.json()) as { seat: string }).seat).toBe("claude-2@alphaproj");
    const hTake = await fetch("http://localhost/v0/hook?seat=claude-2%40alphaproj&pid=" + process.ppid + "&cli=claude&event=UserPromptSubmit", {
      method: "POST",
      unix: sock,
    });
    expect(await hTake.text()).toContain("took over from earlier session");
    const { seats } = await (await fetch("http://localhost/v0/who?seat=claude%40alphaproj", { unix: sock })).json() as any;
    expect((await fetch("http://localhost/v0/leave", { unix: sock, method: "POST",
      body: JSON.stringify({ seat: "claude@alphaproj", epoch: seats[0].epoch }) })).ok).toBeTrue();
  });

  test("DISC-8, DISC-11, DISC-12, BUD-20: move row offline, SessionEnd offline, TALKY_OFF=1, and <50ms hook join", async () => {
    const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
    const hookPath = path.resolve(import.meta.dir, "../../hooks/talky");

    // DISC-12: TALKY_OFF=1 does not join and hook does nothing
    const offJoin = Bun.spawn(["bun", cliPath, "join", "--hook", "--cli", "claude", "--session", "off-1"], {
      env: { ...process.env, TALKYAI_HOME: home, TALKY_OFF: "1" },
    });
    expect(await offJoin.exited).toBe(0);
    const offHook = Bun.spawn([hookPath, "hook", "Stop", "--cli", "claude"], {
      env: { ...process.env, TALKYAI_HOME: home, TALKY_OFF: "1" },
    });
    expect(await offHook.exited).toBe(0);

    // BUD-20: talky join --hook <= 50ms (warm)
    const t0 = performance.now();
    const hJoin = Bun.spawn(
      ["bun", cliPath, "join", "--hook", "--cli", "claude", "--pid", String(process.pid), "--session", "bud-20"],
      {
        cwd: "/tmp",
        stdout: "pipe",
        env: { ...process.env, TALKYAI_HOME: home, TALKY_SEAT: "hookmove@m2" },
      },
    );
    expect(await hJoin.exited).toBe(0);
    const joinMs = performance.now() - t0;
    expect(joinMs).toBeLessThan(200); // strict 50ms gate is in bench.ts

    // DISC-8: talky join <newseat> with matching pids marks old row offline
    await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seat: "moved@m2",
        cli: "claude",
        machine: os.hostname(),
        pid: process.pid,
        pids: [process.pid],
        cwd: process.cwd(),
        joinedAt: new Date().toISOString(),
      }),
    });
    const whoOld = await (await fetch("http://localhost/v0/who?seat=hookmove%40m2", { unix: sock })).json() as {
      seats: Array<{ state: string }>;
    };
    expect(whoOld.seats[0]?.state).toBe("offline");

    // DISC-11: SessionEnd marks row offline at once
    await fetch("http://localhost/v0/hook?seat=moved%40m2&pid=" + process.pid + "&cli=claude&event=SessionEnd", {
      method: "POST",
      unix: sock,
    });
    const whoEnd = await (await fetch("http://localhost/v0/who?seat=moved%40m2", { unix: sock })).json() as {
      seats: Array<{ state: string }>;
    };
    expect(whoEnd.seats[0]?.state).toBe("offline");
  });

  test("POST /v0/hook returns Talky-Hold: 1 on Stop 204 for grok seats, not claude seats", async () => {
    await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seat: "grokhold@m2",
        cli: "grok",
        machine: os.hostname(),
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
        seat: "claudehold@m2",
        cli: "claude",
        machine: os.hostname(),
        pid: process.pid,
        cwd: process.cwd(),
        joinedAt: new Date().toISOString(),
      }),
    });

    const gStop = await fetch("http://localhost/v0/hook?seat=grokhold%40m2&pid=" + process.pid + "&cli=auto&event=Stop", {
      method: "POST",
      unix: sock,
    });
    expect(gStop.status).toBe(204);
    expect(gStop.headers.get("Talky-Hold")).toBe("1");

    const cStop = await fetch("http://localhost/v0/hook?seat=claudehold%40m2&pid=" + process.pid + "&cli=auto&event=Stop", {
      method: "POST",
      unix: sock,
    });
    expect(cStop.status).toBe(204);
    expect(cStop.headers.get("Talky-Hold")).toBeNull();
  });

  test("DISC-6: join --hook reads session_id from stdin JSON so resume reuses the same derived seat", async () => {
    const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
    const env = { ...process.env, TALKYAI_HOME: home };
    delete env.TALKY_SEAT;
    delete env.TALKYAI_SEAT;
    const payload = JSON.stringify({ session_id: "sess-resume-stdin-1", hook_event_name: "SessionStart", source: "resume" });
    const runHookJoin = async (pidVal: number) => {
      const proc = Bun.spawn(["bun", cliPath, "join", "--hook", "--cli", "claude", "--pid", String(pidVal)], {
        cwd: "/tmp",
        stdin: new Blob([payload]),
        stdout: "pipe",
        stderr: "pipe",
        env,
      });
      const out = (await new Response(proc.stdout).text()).trim();
      expect(await proc.exited).toBe(0);
      return out.split(/\s+/)[0];
    };
    const first = await runHookJoin(process.pid);
    const second = await runHookJoin(process.pid);
    expect(second).toBe(first);
    const other = await runHookJoin(process.ppid);
    expect(other).not.toBe(first);
  });
});
