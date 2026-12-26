import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "..");

async function run(cmd: string[], env: Record<string, string>, cwd: string) {
  const proc = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exit };
}

async function stop(proc: { kill: (sig?: NodeJS.Signals) => void; exited: Promise<number> } | null) {
  if (!proc) return;
  try { proc.kill("SIGTERM"); } catch { /* already gone */ }
  await Promise.race([proc.exited, Bun.sleep(1500)]);
  try { proc.kill("SIGKILL"); } catch { /* already gone */ }
  await proc.exited.catch(() => 0);
}

test("a packed tarball runs outside the repo, installs into an isolated home, and tears the hub down", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "talky-pack-"));
  const packDir = path.join(root, "pack");
  const installed = path.join(root, "installed");
  const userHome = path.join(root, "home");
  const dataHome = path.join(root, "data");
  const hubHome = path.join(root, "hub");
  fs.mkdirSync(packDir);
  fs.mkdirSync(installed);
  let hub: ReturnType<typeof Bun.spawn> | null = null;
  const sleepers: Array<ReturnType<typeof Bun.spawn>> = [];
  try {
    const packed = Bun.spawnSync(["bun", "pm", "pack", "--destination", packDir, "--quiet", "--ignore-scripts"], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (packed.exitCode !== 0) throw new Error(`bun pm pack failed: ${new TextDecoder().decode(packed.stderr)}`);
    const tarball = fs.readdirSync(packDir).find((name) => name.endsWith(".tgz"));
    if (!tarball) throw new Error("bun pm pack wrote no tarball");
    const tarballPath = path.join(packDir, tarball);
    expect(tarballPath.startsWith(repoRoot)).toBe(false);
    expect(fs.statSync(tarballPath).size).toBeLessThanOrEqual(200 * 1024);

    const tar = Bun.spawnSync(["tar", "-xzf", tarballPath, "-C", installed], { stdout: "pipe", stderr: "pipe" });
    if (tar.exitCode !== 0) throw new Error(`tar failed: ${new TextDecoder().decode(tar.stderr)}`);
    const pkgDir = path.join(installed, "package");
    expect(path.resolve(pkgDir).startsWith(repoRoot)).toBe(false);
    for (const rel of ["package.json", "src/cli.ts", "hooks/talky", "INTERFACE.md", "README.md", "docs/clis.md"]) {
      expect(fs.existsSync(path.join(pkgDir, rel))).toBe(true);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as {
      name: string;
      private?: boolean;
      version: string;
      repository?: string | { url?: string };
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(manifest.name).toBe("talkyai");
    const repoUrl = typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
    expect(manifest.private === true || (typeof repoUrl === "string" && repoUrl.trim().length > 0)).toBe(true);
    expect(manifest.dependencies).toBeUndefined();
    expect(manifest.devDependencies).toBeUndefined();

    const cli = path.join(pkgDir, "src/cli.ts");
    const hook = path.join(pkgDir, "hooks/talky");
    const env = { ...process.env, HOME: userHome, TALKYAI_HOME: dataHome } as Record<string, string>;
    const version = await run(["bun", cli, "--version"], env, pkgDir);
    expect(version.exit).toBe(0);
    expect(version.stdout.trim()).toBe(`talky ${manifest.version}`);
    const short = await run(["bun", cli, "-v"], env, pkgDir);
    expect(short.exit).toBe(0);
    expect(short.stdout.trim()).toBe(`talky ${manifest.version}`);
    const help = await run(["bun", cli, "--help"], env, pkgDir);
    expect(help.exit).toBe(0);
    expect(help.stdout).toContain("Usage: talky");

    for (const target of ["claude", "agy"]) {
      const dry = await run(["bun", cli, "install", target, "--dry-run"], env, pkgDir);
      expect(dry.exit).toBe(0);
      expect(dry.stdout).toContain(" hook ");
      expect(dry.stdout).toContain(hook);
      expect(dry.stdout).toContain("--bun");
      expect(dry.stdout).not.toContain(repoRoot);
    }
    expect(fs.existsSync(path.join(userHome, ".claude", "settings.json"))).toBe(false);
    expect(fs.existsSync(path.join(userHome, ".gemini", "config", "hooks.json"))).toBe(false);

    const installedAgy = await run(["bun", cli, "install", "agy"], env, pkgDir);
    expect(installedAgy.exit).toBe(0);
    const agyFile = path.join(userHome, ".gemini", "config", "hooks.json");
    const agyJson = fs.readFileSync(agyFile, "utf8");
    expect(agyJson).toContain(" hook ");
    expect(agyJson).toContain(hook);
    expect(agyJson).toContain("--bun");
    expect(agyJson).not.toContain(repoRoot);
    expect(JSON.parse(fs.readFileSync(path.join(dataHome, "installed.json"), "utf8")) as string[]).toContain("agy");

    const removed = await run(["bun", cli, "uninstall", "agy"], env, pkgDir);
    expect(removed.exit).toBe(0);
    expect((JSON.parse(fs.readFileSync(agyFile, "utf8")) as { talkyai?: unknown }).talkyai).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(path.join(dataHome, "installed.json"), "utf8")) as string[]).not.toContain("agy");

    const hubEnv = { ...process.env, HOME: userHome, TALKYAI_HOME: hubHome } as Record<string, string>;
    hub = Bun.spawn(["bun", cli, "hub"], { cwd: pkgDir, env: hubEnv, stdout: "ignore", stderr: "ignore" });
    const sock = path.join(hubHome, "hub.sock");
    let healthy = false;
    for (let i = 0; i < 80; i++) {
      if (fs.existsSync(sock)) {
        try {
          if ((await fetch("http://localhost/v0/health", { unix: sock })).ok) { healthy = true; break; }
        } catch { /* hub still binding */ }
      }
      await Bun.sleep(25);
    }
    expect(healthy).toBe(true);
    const aliceProc = Bun.spawn(["sleep", "120"], { stdout: "ignore", stderr: "ignore" });
    const bobProc = Bun.spawn(["sleep", "120"], { stdout: "ignore", stderr: "ignore" });
    sleepers.push(aliceProc, bobProc);
    expect((await run(["bun", cli, "join", "alice@pack", "--cli", "claude", "--pid", String(aliceProc.pid)], hubEnv, pkgDir)).exit).toBe(0);
    expect((await run(["bun", cli, "join", "bob@pack", "--cli", "claude", "--pid", String(bobProc.pid)], hubEnv, pkgDir)).exit).toBe(0);
    const sent = await run(["bun", cli, "send", "--as", "alice@pack", "bob@pack", "from the tarball"], hubEnv, pkgDir);
    expect(sent.exit).toBe(0);
    expect(sent.stdout.trim().length).toBeGreaterThan(0);
    const unread = await run(["bun", cli, "unread", "--as", "bob@pack"], hubEnv, pkgDir);
    expect(unread.exit).toBe(0);
    expect(unread.stdout).toContain("from the tarball");
    expect((await run([hook, "hook", "PostToolUse", "--cli", "claude"], { ...hubEnv, TALKY_SEAT: "bob@pack" }, pkgDir)).exit).toBe(0);
  } finally {
    for (const proc of sleepers) {
      try { proc.kill(); } catch { /* already gone */ }
    }
    await stop(hub);
    fs.rmSync(root, { recursive: true, force: true });
    expect(fs.existsSync(root)).toBe(false);
  }
}, 30000);
