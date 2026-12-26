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
  peerSendDeliveredMs: number;
  peerIdleRssMb: number;
  npmPackageKb: number;
  promptHookReadMs: number;
  idleTimersMax: number;
}

const repoRoot = path.resolve(import.meta.dir, "..");
const tmpDir = os.tmpdir();
const tmpRel = path.relative(tmpDir, repoRoot);
const insideTmp = tmpRel === "" || (!tmpRel.startsWith("..") && !path.isAbsolute(tmpRel));
const scanDir = insideTmp ? tmpDir : path.dirname(repoRoot);
const scanEntries = fs.readdirSync(scanDir).length;
if (scanEntries > 5000) {
  console.error(`Talky bench refused to start.\nBun module resolver scans parent directories.\n${scanDir} has ${scanEntries} entries, over 5000.\nRun the bench outside /tmp.`);
  process.exit(1);
}
if (!insideTmp) {
  const tmpEntries = fs.readdirSync(tmpDir).length;
  if (tmpEntries > 5000) console.error(`Talky bench warning: ${tmpDir} has ${tmpEntries} entries, over 5000.\nBun module resolver scans parent directories. Run the bench outside /tmp.`);
}
const budgets = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "budgets.json"), "utf8"),
) as Budgets;

const cliPath = path.join(repoRoot, "src/cli.ts");
const talkyBin = path.join(repoRoot, "hooks/talky");
const hookBench = [talkyBin, "hook", "PostToolUse", "--cli", "claude", "--bun", process.execPath];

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

const transpiler = new Bun.Transpiler({ loader: "ts" });

function countLinesInDir(dir: string, stripTs = false): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += countLinesInDir(full, stripTs);
    } else if (entry.isFile()) {
      const raw = fs.readFileSync(full, "utf8");
      if (stripTs && full.endsWith(".ts")) {
        total += transpiler
          .transformSync(raw)
          .split("\n")
          .filter((l) => l.trim().length > 0).length;
      } else if (raw.length > 0) {
        total += raw.split("\n").length - (raw.endsWith("\n") ? 1 : 0);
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
  const nm = path.join(repoRoot, "node_modules");
  if (fs.existsSync(nm) && fs.readdirSync(nm).some((entry) => !entry.startsWith("."))) count += 1;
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


async function stopProc(proc: ReturnType<typeof Bun.spawn> | null) {
  if (!proc) return;
  try { proc.kill(); } catch { /* already gone */ }
  await Promise.race([proc.exited, Bun.sleep(1500)]);
  try { proc.kill("SIGKILL"); } catch { /* already gone */ }
  await proc.exited.catch(() => 0);
}

async function measurePeerLink(cli: string): Promise<{ sendMs: number; rssMb: number }> {
  const homeA = fs.mkdtempSync(path.join(os.tmpdir(), "talky-bench-peer-a-"));
  const homeB = fs.mkdtempSync(path.join(os.tmpdir(), "talky-bench-peer-b-"));
  const envA = { ...process.env, TALKYAI_HOME: homeA, TALKY_HUB_NAME: "alpha", TALKY_ALLOW_LINK_CMD: "1" } as Record<string, string>;
  const envB = { ...process.env, TALKYAI_HOME: homeB, TALKY_HUB_NAME: "beta" } as Record<string, string>;
  let hubA: ReturnType<typeof Bun.spawn> | null = null;
  let hubB: ReturnType<typeof Bun.spawn> | null = null;
  let peer: ReturnType<typeof Bun.spawn> | null = null;
  const sockA = path.join(homeA, "hub.sock");
  const sockB = path.join(homeB, "hub.sock");
  const waitSock = async (sock: string) => {
    for (let i = 0; i < 80; i++) {
      if (fs.existsSync(sock)) {
        try {
          if ((await fetch("http://localhost/v0/health", { unix: sock })).ok) return;
        } catch { /* still binding */ }
      }
      await Bun.sleep(25);
    }
    throw new Error(`hub socket ${sock} did not start`);
  };
  try {
    hubA = Bun.spawn(["bun", cli, "hub"], { stdout: "ignore", stderr: "ignore", env: envA });
    hubB = Bun.spawn(["bun", cli, "hub"], { stdout: "ignore", stderr: "ignore", env: envB });
    await waitSock(sockA);
    await waitSock(sockB);
    await timeCmd(["bun", cli, "join", "alice@bench", "--cli", "claude", "--pid", String(process.pid)], envA);
    await timeCmd(["bun", cli, "join", "bob@bench", "--cli", "claude", "--pid", String(process.pid)], envB);
    const cmd = JSON.stringify(["env", `TALKYAI_HOME=${homeB}`, "bun", cli, "peer"]);
    await timeCmd(["bun", cli, "link", "hub-b", "--cmd-json", cmd], envA);
    for (let i = 0; i < 50; i++) {
      const who = (await (await fetch("http://localhost/v0/who?seat=bob%40bench", { unix: sockA })).json()) as { seats?: Array<{ seat: string }> };
      if (who.seats?.some((s) => s.seat === "bob@bench")) break;
      await Bun.sleep(40);
    }
    const samples: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const sent = Bun.spawn(["bun", cli, "send", "--as", "alice@bench", "bob@bench", `peer-budget-${i}`], { stdout: "pipe", stderr: "pipe", env: envA });
      const out = await new Response(sent.stdout).text();
      const err = await new Response(sent.stderr).text();
      const code = await sent.exited;
      if (code !== 0) throw new Error(`peer send failed (${code}): ${err || out}`);
      const id = out.trim().split("\n")[0];
      const deadline = Date.now() + 2000;
      let seen = false;
      while (Date.now() < deadline) {
        const body = (await (await fetch(`http://localhost/v0/receipts/${encodeURIComponent(id)}`, { unix: sockA })).json()) as { receipts?: Array<{ seat: string; deliveredAt?: string }> };
        if (body.receipts?.some((r) => r.seat === "bob@bench" && r.deliveredAt)) { seen = true; break; }
        await Bun.sleep(5);
      }
      if (!seen) throw new Error(`delivered was not seen for ${id}`);
      samples.push(performance.now() - t0);
    }
    peer = Bun.spawn(["bun", cli, "peer"], { stdin: "pipe", stdout: "ignore", stderr: "ignore", env: envB });
    await Bun.sleep(150);
    const rssMb = await getRssMb(peer.pid);
    return { sendMs: median(samples), rssMb };
  } finally {
    await stopProc(peer);
    await stopProc(hubA);
    await stopProc(hubB);
    fs.rmSync(homeA, { recursive: true, force: true });
    fs.rmSync(homeB, { recursive: true, force: true });
  }
}


async function measureNpmPackageKb(): Promise<number> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "talky-pack-kb-"));
  try {
    const proc = Bun.spawn(["bun", "pm", "pack", "--destination", dir, "--quiet", "--ignore-scripts"], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const err = await new Response(proc.stderr).text();
    const code = await proc.exited;
    if (code !== 0) throw new Error(`bun pm pack failed (${code}): ${err}`);
    const tarball = fs.readdirSync(dir).find((name) => name.endsWith(".tgz"));
    if (!tarball) throw new Error("bun pm pack wrote no tarball");
    return fs.statSync(path.join(dir, tarball)).size / 1024;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "talky-bench-"));
  const env = { ...process.env, TALKYAI_HOME: tmpHome } as Record<string, string>;
  let hubProc: ReturnType<typeof Bun.spawn> | null = null;
  const sleepers: Array<ReturnType<typeof Bun.spawn>> = [];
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

    // Join two fake seats, mark bob working via talky hook
    const aliceProc = Bun.spawn(["sleep", "120"], { stdout: "ignore", stderr: "ignore" });
    sleepers.push(aliceProc);
    await timeCmd(["bun", cliPath, "join", "alice@bench", "--cli", "claude", "--pid", String(aliceProc.pid)], env);
    await timeCmd(["bun", cliPath, "join", "bob@bench", "--cli", "claude", "--cli-version", "2.1.348", "--pid", String(process.pid)], env);
    await timeCmd(hookBench, env);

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

    // 4a. Handoff latency (open listener wait -> response)
    const danProc = Bun.spawn(["sleep", "120"], { stdout: "ignore", stderr: "ignore" });
    sleepers.push(danProc);
    await timeCmd(["bun", cliPath, "join", "dan@bench", "--cli", "claude", "--pid", String(danProc.pid)], env);
    const danWho = (await (await fetch("http://localhost/v0/who?seat=dan%40bench", { unix: sockPath })).json()) as {
      seats: Array<{ epoch: number }>;
    };
    const danEpoch = danWho.seats[0].epoch;
    const handoffWait = fetch(
      `http://localhost/v0/wait?seat=dan%40bench&epoch=${danEpoch}&mode=listener&timeout=10`,
      { unix: sockPath },
    ).then(async (res) => {
      await res.json();
      return Date.now();
    });
    await Bun.sleep(40);
    const handoffSend = Bun.spawn(
      ["bun", cliPath, "send", "--as", "alice@bench", "dan@bench", "handoff-bench"],
      { stdout: "pipe", stderr: "pipe", env },
    );
    const handoffOut = await new Response(handoffSend.stdout).text();
    await handoffSend.exited;
    const handoffDoneMs = await handoffWait;
    const handoffMsgId = handoffOut.trim().split("\n")[0];
    const hRec = (await (
      await fetch(`http://localhost/v0/receipts/${encodeURIComponent(handoffMsgId)}`, { unix: sockPath })
    ).json()) as { receipts: Array<{ sentAt: string }> };
    const handoffMs = Math.max(0, handoffDoneMs - Date.parse(hRec.receipts[0].sentAt));

    // 5. Hook line with no unread message (clear unread first via unread verb)
    await timeCmd(["bun", cliPath, "unread", "--as", "bob@bench"], env);
    const hookSamples: number[] = [];
    for (let i = 0; i < 5; i++) {
      hookSamples.push(
        await timeCmd(hookBench, env),
      );
    }
    const hookNoUnreadMs = median(hookSamples);

    // 6. Hook line with an unread message (talky hook writes it, then marks shown)
    const hookUnreadSamples: number[] = [];
    for (let i = 0; i < 5; i++) {
      await timeCmd(
        ["bun", cliPath, "send", "--as", "alice@bench", "bob@bench", `hook-unread-${i}`],
        env,
      );
      hookUnreadSamples.push(
        await timeCmd(hookBench, env),
      );
    }
    const hookWithUnreadMs = median(hookUnreadSamples);

    const promptProc = Bun.spawn(["bun", cliPath, "send", "--as", "alice@bench", "bob@bench", "prompt-read"], { stdout: "pipe", stderr: "pipe", env });
    const promptOut = (await new Response(promptProc.stdout).text()).trim().split("\n")[0];
    if ((await promptProc.exited) !== 0) throw new Error(`prompt send failed: ${promptOut}`);
    const promptHook = Bun.spawn([talkyBin, "hook", "UserPromptSubmit", "--cli", "claude", "--bun", process.execPath], { stdout: "pipe", stderr: "pipe", env });
    const promptHookErr = await new Response(promptHook.stderr).text();
    if ((await promptHook.exited) !== 0) throw new Error(`prompt hook failed: ${promptHookErr}`);
    const promptRec = (await (await fetch(`http://localhost/v0/receipts/${encodeURIComponent(promptOut)}`, { unix: sockPath })).json()) as { receipts: Array<{ seat: string; sentAt: string; readAt: string | null }> };
    const promptRow = promptRec.receipts.find((row) => row.seat === "bob@bench");
    const promptHookReadMs = promptRow?.readAt ? Date.parse(promptRow.readAt) - Date.parse(promptRow.sentAt) : 999999;

    const idleHome = fs.mkdtempSync(path.join(os.tmpdir(), "talky-bench-idle-"));
    const prevHome = process.env.TALKYAI_HOME;
    process.env.TALKYAI_HOME = idleHome;
    let idleTimers = -1;
    try {
      const { TalkyHub } = await import("../src/delivery/hub.ts");
      const idleHub = new TalkyHub();
      await idleHub.start();
      idleTimers = (idleHub as unknown as { peers: { timerCount(): number } }).peers.timerCount();
      idleHub.stop();
    } finally {
      if (prevHome === undefined) delete process.env.TALKYAI_HOME;
      else process.env.TALKYAI_HOME = prevHome;
      fs.rmSync(idleHome, { recursive: true, force: true });
    }

    // 7. Source line count under src/ (stripped via Bun.Transpiler) and hooks/
    const sourceLines =
      countLinesInDir(path.join(repoRoot, "src"), true) +
      countLinesInDir(path.join(repoRoot, "hooks"), false);

    // 8. Zero dependencies
    const deps = countDependencies();

    // 9. M2 Discovery budgets: BUD-19 (scan <= 50 ms), BUD-20 (hook join <= 50 ms), BUD-21 (join starting hub <= 100 ms)
    await timeCmd(["bun", cliPath, "scan", "--json"], env);
    const scanSamples: number[] = [];
    for (let i = 0; i < 5; i++) scanSamples.push(await timeCmd(["bun", cliPath, "scan", "--json"], env));
    const scanMs = median(scanSamples);

    const hookJoinSamples: number[] = [];
    for (let i = 0; i < 5; i++) {
      hookJoinSamples.push(
        await timeCmd(
          ["bun", cliPath, "join", "--hook", "--cli", "claude", "--pid", String(process.pid), "--session", `bench-hj-${i}`],
          { ...env, TALKY_SEAT: `benchhj${i}@bench` },
        ),
      );
    }
    const hookJoinMs = median(hookJoinSamples);

    const startHome = fs.mkdtempSync(path.join(os.tmpdir(), "talky-bench-start-"));
    let joinStartHubMs = 0;
    try {
      joinStartHubMs = await timeCmd(
        ["bun", cliPath, "join", "autostart@bench", "--cli", "claude", "--pid", String(process.pid)],
        { ...process.env, TALKYAI_HOME: startHome },
      );
    } finally {
      try {
        const pid = Number(fs.readFileSync(path.join(startHome, "hub.lock", "pid"), "utf8").trim());
        if (pid > 0) process.kill(pid, "SIGTERM");
      } catch {}
      await Bun.sleep(50);
      fs.rmSync(startHome, { recursive: true, force: true });
    }

    report("cliColdStartMs", cliColdStartMs, budgets.cliColdStartMs, "ms");
    report("localSendAckMs", localSendAckMs, budgets.localSendAckMs, "ms");
    report("hookNoUnreadMs", hookNoUnreadMs, budgets.hookNoUnreadMs, "ms");
    report("hookWithUnreadMs", hookWithUnreadMs, budgets.hookWithUnreadMs, "ms");
    report("handoffMs (BUD-10)", handoffMs, budgets.notifiedMs, "ms");
    report("scanMs (BUD-19)", scanMs, 50, "ms");
    report("hookJoinMs (BUD-20)", hookJoinMs, 50, "ms");
    report("joinStartHubMs (BUD-21)", joinStartHubMs, 100, "ms");
    report("hubIdleRssMb", hubIdleRssMb, budgets.hubIdleRssMb, "MB");
    report("sourceLinesMax", sourceLines, budgets.sourceLinesMax, "lines");
    report("dependenciesMax", deps, budgets.dependenciesMax, "deps");
    const npmPackageKb = await measureNpmPackageKb();
    report("npmPackageKb (BUD-16)", npmPackageKb, budgets.npmPackageKb, "KB");

    const peer = await measurePeerLink(cliPath);
    report("peerSendDeliveredMs (BUD-17)", peer.sendMs, budgets.peerSendDeliveredMs, "ms");
    report("peerIdleRssMb (BUD-18)", peer.rssMb, budgets.peerIdleRssMb, "MB");
    report("promptHookReadMs (BUD-14)", promptHookReadMs, budgets.promptHookReadMs, "ms");
    report("idleTimersMax (BUD-15)", idleTimers, budgets.idleTimersMax, "timers");

    return failed ? 1 : 0;
  } finally {
    for (const proc of sleepers) {
      try { proc.kill(); } catch { /* already gone */ }
    }
    if (hubProc) {
      hubProc.kill();
      await hubProc.exited;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

process.exit(await main());
