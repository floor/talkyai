import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

describe("M2 Step 5: DISC-26, DISC-27, BUD-21", () => {
  const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");

  test("DISC-26, BUD-21: join starts the hub when none answers and survives after join exits", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "talky-m2-s5-join-"));
    const sock = path.join(tmpHome, "hub.sock");
    try {
      const proc = Bun.spawn(
        ["bun", cliPath, "join", "auto@m2", "--cli", "claude", "--pid", String(process.pid)],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, TALKYAI_HOME: tmpHome },
        },
      );
      expect(await proc.exited).toBe(0);
      const h = await fetch("http://localhost/v0/health", { unix: sock } as RequestInit);
      expect(h.ok).toBe(true);
    } finally {
      try {
        const pid = Number(fs.readFileSync(path.join(tmpHome, "hub.lock", "pid"), "utf8").trim());
        if (pid > 0) process.kill(pid, "SIGTERM");
      } catch {}
      await Bun.sleep(100);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("DISC-26: join recovers quickly when hub.sock is stale without waiting for the 1.5s fallback", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "talky-m2-s5-stale-"));
    const sock = path.join(tmpHome, "hub.sock");
    try {
      fs.writeFileSync(sock, "");
      const t0 = performance.now();
      const proc = Bun.spawn(
        ["bun", cliPath, "join", "stale@m2", "--cli", "claude", "--pid", String(process.pid)],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, TALKYAI_HOME: tmpHome },
        },
      );
      expect(await proc.exited).toBe(0);
      expect(performance.now() - t0).toBeLessThan(1200);
      const h = await fetch("http://localhost/v0/health", { unix: sock } as RequestInit);
      expect(h.ok).toBe(true);
    } finally {
      try {
        const pid = Number(fs.readFileSync(path.join(tmpHome, "hub.lock", "pid"), "utf8").trim());
        if (pid > 0) process.kill(pid, "SIGTERM");
      } catch {}
      await Bun.sleep(100);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("DISC-27: five concurrent hub starts on a stale socket leave exactly one healthy hub", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "talky-m2-s5-race-"));
    const sock = path.join(tmpHome, "hub.sock");
    const env = { ...process.env, TALKYAI_HOME: tmpHome };
    const spawned: ReturnType<typeof Bun.spawn>[] = [];
    const health = () => fetch("http://localhost/v0/health", { unix: sock } as RequestInit);
    try {
      const first = Bun.spawn(["bun", cliPath, "hub"], { stdout: "ignore", stderr: "ignore", env });
      spawned.push(first);
      let up = false;
      const started = Date.now() + 10_000;
      while (Date.now() < started) {
        try {
          if ((await health()).ok) { up = true; break; }
        } catch {}
        await Bun.sleep(20);
      }
      expect(up).toBe(true);
      first.kill("SIGKILL");
      await first.exited;
      expect(fs.existsSync(sock)).toBe(true);

      const hubs = [0, 1, 2, 3, 4].map(() => {
        const proc = Bun.spawn(["bun", cliPath, "hub"], { stdout: "ignore", stderr: "ignore", env });
        spawned.push(proc);
        return proc;
      });
      const deadline = Date.now() + 15_000;
      let alive = hubs;
      while (Date.now() < deadline) {
        alive = hubs.filter((h) => h.exitCode === null && !h.killed);
        if (alive.length === 1) {
          try { if ((await health()).ok) break; } catch {}
        }
        const pending = hubs.filter((h) => h.exitCode === null);
        await Promise.race(pending.length ? [...pending.map((h) => h.exited), Bun.sleep(50)] : [Bun.sleep(50)]);
      }
      alive = hubs.filter((h) => h.exitCode === null && !h.killed);
      expect(alive.length).toBe(1);
      expect((await health()).ok).toBe(true);
    } finally {
      for (const proc of spawned) {
        try { proc.kill("SIGKILL"); } catch {}
      }
      await Promise.all(spawned.map((proc) => proc.exited.catch(() => 0)));
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 30_000);
});
