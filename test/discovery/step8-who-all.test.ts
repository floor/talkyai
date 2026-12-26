import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TalkyHub } from "../../src/delivery/hub.ts";

describe("M2 Step 8: DISC-20, HTTP-13 who --all on one machine", () => {
  let home: string;
  let sock: string;
  let hub: TalkyHub;
  const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-m2-s8-"));
    process.env.TALKYAI_HOME = home;
    sock = path.join(home, "hub.sock");
    hub = new TalkyHub();
    await hub.start();
  });

  afterAll(() => {
    hub.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  test("HTTP-13, DISC-20: GET /v0/who?all=1 and talky who --all show joined seats and machine scan block", async () => {
    const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "talky-whoall-dir-")));
    const unjoined = Bun.spawn(["sleep", "20"], { cwd: workDir, stdout: "ignore", stderr: "ignore" });
    await Bun.sleep(100);

    try {
      await fetch("http://localhost/v0/join", {
        method: "POST",
        unix: sock,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seat: "joined@m2",
          cli: "claude",
          machine: os.hostname(),
          pid: process.pid,
          cwd: workDir,
          joinedAt: new Date().toISOString(),
        }),
      });

      const oldExtra = process.env.TALKY_SCAN_EXTRA;
      process.env.TALKY_SCAN_EXTRA = "sleep";
      try {
        const res = await fetch("http://localhost/v0/who?all=1", { unix: sock });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          seats: Array<{ seat: string }>;
          machines: Array<{ machine: string; answered: boolean; seen: Array<{ pid: number }> }>;
        };
        expect(body.seats.some((s) => s.seat === "joined@m2")).toBe(true);
        expect(body.machines[0]?.answered).toBe(true);
        expect(body.machines[0]?.seen.some((s) => s.pid === unjoined.pid)).toBe(true);

        const cliProc = Bun.spawn(["bun", cliPath, "who", "--all"], {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, TALKYAI_HOME: home, TALKY_SCAN_EXTRA: "sleep" },
        });
        const out = await new Response(cliProc.stdout).text();
        expect(await cliProc.exited).toBe(0);
        expect(out).toContain("joined@m2");
        expect(out).toContain("Machine:");
        expect(out).toContain("seen, not joined");
      } finally {
        if (oldExtra === undefined) delete process.env.TALKY_SCAN_EXTRA;
        else process.env.TALKY_SCAN_EXTRA = oldExtra;
      }
    } finally {
      unjoined.kill();
      await unjoined.exited;
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });
});
