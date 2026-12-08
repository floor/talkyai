import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

interface Budgets {
  cliColdStartMs: number;
  localSendAckMs: number;
  hookNoUnreadMs: number;
  hookWithUnreadMs: number;
  notifiedMs: number;
  hubIdleRssMb: number;
  sourceLinesMax: number;
  dependenciesMax: number;
}

const repoRoot = path.resolve(import.meta.dir, "..");
const budgets = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "budgets.json"), "utf8"),
) as Budgets;

const cliPath = path.join(repoRoot, "src/cli.ts");
const hookPath = path.join(repoRoot, "hooks/talky-hook.sh");

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function timeCmd(cmd: string[], env: Record<string, string>): Promise<number> {
  const t0 = performance.now();
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", env });
  const code = await proc.exited;
  const elapsed = performance.now() - t0;
  if (code !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`Command failed (${code}): ${cmd.join(" ")}\n${err}`);
  }
  return elapsed;
}

function countLinesInDir(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += countLinesInDir(full);
    } else if (entry.isFile()) {
      const content = fs.readFileSync(full, "utf8");
      if (content.length > 0) {
        total += content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
      }
    }
  }
  return total;
}

function countDependencies(): number {
  let count = 0;
  const pkgPath = path.join(repoRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    count += Object.keys(pkg.dependencies ?? {}).length;
    count += Object.keys(pkg.devDependencies ?? {}).length;
  }
  if (fs.existsSync(path.join(repoRoot, "node_modules"))) {
    count += 1;
  }
  return count;
}

async function getRssMb(pid: number): Promise<number> {
  const proc = Bun.spawn(["ps", "-o", "rss=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = (await new Response(proc.stdout).text()).trim();
  await proc.exited;
  const kb = Number(out);
  if (!Number.isFinite(kb) || kb <= 0) {
    throw new Error(`Failed to read RSS for pid ${pid}: ${out}`);
  }
  return kb / 1024;
}

async function main(): Promise<number> {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "talking-bench-"));
  const env = { ...process.env, TALKING_HOME: tmpHome } as Record<string, string>;
  let hubProc: ReturnType<typeof Bun.spawn> | null = null;
  let mockRunServer: ReturnType<typeof Bun.serve> | null = null;
  let failed = false;

  const report = (name: string, measured: number, budget: number, unit: string) => {
    const ok = measured <= budget;
    if (!ok) failed = true;
    const status = ok ? "PASS" : "FAIL";
    const fmt = Number.isInteger(measured) ? String(measured) : measured.toFixed(1);
    console.log(`${status}  ${name}: ${fmt} ${unit} (budget <= ${budget} ${unit})`);
  };

  try {
    // 1. CLI cold start
    const coldSamples: number[] = [];
    for (let i = 0; i < 5; i++) {
      coldSamples.push(await timeCmd(["bun", cliPath, "--help"], env));
    }
    const cliColdStartMs = median(coldSamples);

    // 2. Start hub and measure idle RSS
    hubProc = Bun.spawn(["bun", cliPath, "hub"], {
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    const sockPath = path.join(tmpHome, "hub.sock");
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(sockPath)) break;
      await Bun.sleep(50);
    }
    if (!fs.existsSync(sockPath)) {
      throw new Error("Hub did not create hub.sock in time");
    }
    await Bun.sleep(100);
    const hubIdleRssMb = await getRssMb(hubProc.pid);

    // Join two fake seats, mark bob working via hook file
    await timeCmd(["bun", cliPath, "join", "alice@bench", "--cli", "claude"], env);
    await timeCmd(["bun", cliPath, "join", "bob@bench", "--cli", "claude"], env);
    fs.mkdirSync(path.join(tmpHome, "presence"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, "presence", "bob@bench.json"),
      JSON.stringify({
        seat: "bob@bench",
        state: "working",
        since: new Date().toISOString(),
        event: "PostToolUse",
      }) + "\n",
    );

    // 3. Local send acknowledged
    const sendSamples: number[] = [];
    for (let i = 0; i < 5; i++) {
      sendSamples.push(
        await timeCmd(
          ["bun", cliPath, "send", "--as", "alice@bench", "bob@bench", `ping-${i}`],
          env,
        ),
      );
    }
    const localSendAckMs = median(sendSamples);

    // 4. Notified latency (send to idle joined seat with run-<seat>.sock -> notifiedAt in receipts)
    await timeCmd(["bun", cliPath, "join", "carol@bench", "--cli", "claude"], env);
    mockRunServer = Bun.serve({
      unix: path.join(tmpHome, "run-carol@bench.sock"),
      fetch: () => Response.json({ ok: true }),
    });
    fs.writeFileSync(
      path.join(tmpHome, "presence", "carol@bench.json"),
      JSON.stringify({
        seat: "carol@bench",
        state: "idle",
        since: new Date().toISOString(),
        event: "Stop",
      }) + "\n",
    );
    const sendProc = Bun.spawn(
      ["bun", cliPath, "send", "--as", "alice@bench", "carol@bench", "notify-bench"],
      { stdout: "pipe", stderr: "pipe", env },
    );
    const sendOut = await new Response(sendProc.stdout).text();
    await sendProc.exited;
    const notifyMsgId = sendOut.trim().split("\n")[0];
    let notifiedMs = -1;
    for (let i = 0; i < 40; i++) {
      const res = await fetch(`http://localhost/receipts/${encodeURIComponent(notifyMsgId)}`, {
        unix: sockPath,
      });
      const data = (await res.json()) as {
        receipts: Array<{ seat: string; sentAt: string; notifiedAt: string | null }>;
      };
      const rec = data.receipts.find((r) => r.seat === "carol@bench");
      if (rec?.notifiedAt) {
        notifiedMs = Math.max(0, Date.parse(rec.notifiedAt) - Date.parse(rec.sentAt));
        break;
      }
      await Bun.sleep(25);
    }
    if (notifiedMs < 0) {
      throw new Error("Timed out waiting for notifiedAt in receipts");
    }

    // 5. Hook line with no unread message (clear unread + ready first)
    const bobUnreadDir = path.join(tmpHome, "unread", "bob@bench");
    if (fs.existsSync(bobUnreadDir)) {
      fs.rmSync(bobUnreadDir, { recursive: true, force: true });
    }
    const bobReadyDir = path.join(tmpHome, "ready", "bob@bench");
    if (fs.existsSync(bobReadyDir)) {
      fs.rmSync(bobReadyDir, { recursive: true, force: true });
    }
    const hookSamples: number[] = [];
    for (let i = 0; i < 5; i++) {
      hookSamples.push(
        await timeCmd(["sh", hookPath, "bob@bench", "claude", "PostToolUse"], env),
      );
    }
    const hookNoUnreadMs = median(hookSamples);

    // 6. Hook line with unread message (hub prepares ready/<seat>/, hook prints without bun)
    const hookUnreadSamples: number[] = [];
    for (let i = 0; i < 5; i++) {
      await timeCmd(
        ["bun", cliPath, "send", "--as", "alice@bench", "bob@bench", `hook-unread-${i}`],
        env,
      );
      hookUnreadSamples.push(
        await timeCmd(["sh", hookPath, "bob@bench", "claude", "PostToolUse"], env),
      );
    }
    const hookWithUnreadMs = median(hookUnreadSamples);

    // 7. Source line count under src/ and hooks/
    const sourceLines =
      countLinesInDir(path.join(repoRoot, "src")) +
      countLinesInDir(path.join(repoRoot, "hooks"));

    // 8. Zero dependencies
    const deps = countDependencies();

    report("cliColdStartMs", cliColdStartMs, budgets.cliColdStartMs, "ms");
    report("localSendAckMs", localSendAckMs, budgets.localSendAckMs, "ms");
    report("hookNoUnreadMs", hookNoUnreadMs, budgets.hookNoUnreadMs, "ms");
    report("hookWithUnreadMs", hookWithUnreadMs, budgets.hookWithUnreadMs, "ms");
    report("notifiedMs", notifiedMs, budgets.notifiedMs, "ms");
    report("hubIdleRssMb", hubIdleRssMb, budgets.hubIdleRssMb, "MB");
    report("sourceLinesMax", sourceLines, budgets.sourceLinesMax, "lines");
    report("dependenciesMax", deps, budgets.dependenciesMax, "deps");

    return failed ? 1 : 0;
  } finally {
    if (mockRunServer) {
      mockRunServer.stop(true);
    }
    if (hubProc) {
      hubProc.kill();
      await hubProc.exited;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

process.exit(await main());
