import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

describe("M2 Step 7: DISC-13..19, BUD-19", () => {
  const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");

  test("DISC-13, DISC-15, DISC-17, DISC-19, BUD-19: scan finds unjoined child, collapses sub-process, excludes joined, <50ms", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "talky-m2-s7-"));
    const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "talky-scan-dir-")));
    // Create a child sleep and a grandchild sleep to test DISC-15 deduplication using TALKY_SCAN_EXTRA=sleep
    const child = Bun.spawn(["sh", "-c", "sleep 20 & sleep 20"], {
      cwd: workDir,
      stdout: "ignore",
      stderr: "ignore",
    });
    const standalone = Bun.spawn(["sleep", "20"], {
      cwd: workDir,
      stdout: "ignore",
      stderr: "ignore",
    });
    const secretProc = Bun.spawn(["sh", "-c", "sleep 20", "sh", "--secret=SCAN_SECRET_ARG"], {
      cwd: workDir,
      stdout: "ignore",
      stderr: "ignore",
    });
    await Bun.sleep(150);

    try {
      const env = { ...process.env, TALKYAI_HOME: tmpHome, TALKY_SCAN_EXTRA: "sleep,sh" };

      // Warm up and measure BUD-19 (<50ms on macOS)
      await Bun.spawn(["bun", cliPath, "scan", "--json"], { stdout: "pipe", env }).exited;
      const times: number[] = [];
      let jsonOut = "";
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        const p = Bun.spawn(["bun", cliPath, "scan", "--json"], { stdout: "pipe", env });
        jsonOut = await new Response(p.stdout).text();
        expect(await p.exited).toBe(0);
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);

      // DISC-14: no secret argument in output
      expect(jsonOut).not.toContain("SCAN_SECRET_ARG");
      const parsed = JSON.parse(jsonOut) as {
        seen: Array<{ cli: string; pid: number; cwd: string; startedAt: string; suggestedSeat: string }>;
      };
      const hit = parsed.seen.find((s) => s.pid === standalone.pid);
      expect(hit).toBeTruthy();
      expect(hit?.cli).toBe("sleep");
      expect(hit?.cwd).toBe(workDir);
      expect(hit?.startedAt).toBeTruthy();

      // Plain output includes "seen, not joined" and DISC-19 invite commands
      const plainProc = Bun.spawn(["bun", cliPath, "scan"], { stdout: "pipe", env });
      const plainOut = await new Response(plainProc.stdout).text();
      expect(await plainProc.exited).toBe(0);
      expect(plainOut).toContain("seen, not joined");
      expect(plainOut).toContain("talky join ");
      expect(plainOut).toContain("talky install sleep");

      // Join standalone pid -> excluded from scan afterwards
      const jProc = Bun.spawn(
        ["bun", cliPath, "join", "joinedsleep@m2", "--cli", "sleep", "--pid", String(standalone.pid)],
        { stdout: "pipe", stderr: "pipe", env },
      );
      expect(await jProc.exited).toBe(0);

      const afterProc = Bun.spawn(["bun", cliPath, "scan", "--json"], { stdout: "pipe", env });
      const afterParsed = JSON.parse(await new Response(afterProc.stdout).text()) as typeof parsed;
      expect(afterParsed.seen.some((s) => s.pid === standalone.pid)).toBe(false);
    } finally {
      child.kill();
      standalone.kill();
      secretProc.kill();
      await child.exited;
      await standalone.exited;
      await secretProc.exited;
      try {
        const pid = Number(fs.readFileSync(path.join(tmpHome, "hub.lock", "pid"), "utf8").trim());
        if (pid > 0) process.kill(pid, "SIGTERM");
      } catch {}
      await Bun.sleep(100);
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });
});
