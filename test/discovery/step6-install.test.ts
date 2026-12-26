import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cursorKindOf } from "../../src/commands/install.ts";

describe("M2 Step 6 & 9: DISC-23, DISC-24, DISC-25, WAKE-9", () => {
  let tmpHome: string;
  const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
  const invoke = async (home: string, ...args: Array<string | Record<string, string>>) => {
    const extra: Record<string, string> = {};
    const words: string[] = [];
    for (const arg of args) typeof arg === "string" ? words.push(arg) : Object.assign(extra, arg);
    const scoped = words.some((arg) => arg === "--scope" || arg.startsWith("--scope=")) ? words : [...words, "--scope", "home"];
    const proc = Bun.spawn(["bun", cliPath, ...scoped], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: home, TALKYAI_HOME: path.join(home, ".talkyai"), ...extra },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  };

  beforeAll(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "talky-m2-s6-"));
  });

  afterAll(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  test("DISC-23: unmeasured CLI is refused and writes nothing", async () => {
    const proc = Bun.spawn(["bun", cliPath, "install", "unknowncli", "--scope", "home"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmpHome },
    });
    expect(await proc.exited).toBe(1);
    expect(fs.existsSync(path.join(tmpHome, ".unknowncli"))).toBe(false);
  });

  test("DISC-24, WAKE-9: install preserves existing settings, is idempotent, detects diffs, requires --replace, uninstall cleans only talky", async () => {
    const claudeDir = path.join(tmpHome, ".claude");
    const settingsPath = path.join(claudeDir, "settings.json");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        theme: "dark",
        hooks: {
          Stop: [
            { hooks: [{ type: "command", command: "echo user-hook" }] },
            { hooks: [{ type: "command", command: "python custom-hook.py join --hook" }] },
          ],
        },
      }),
    );

    // Install claude
    const p1 = Bun.spawn(["bun", cliPath, "install", "claude", "--scope", "home"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmpHome },
    });
    const out1 = await new Response(p1.stdout).text();
    expect(await p1.exited).toBe(0);
    expect(out1).toContain("SessionStart");
    expect(out1).toContain("asyncRewake");

    const written = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
      theme: string;
      hooks: Record<string, Array<{ hooks: Array<{ command: string; asyncRewake?: boolean }> }>>;
    };
    expect(written.theme).toBe("dark");
    expect(written.hooks.Stop.some((g) => g.hooks.some((h) => h.command === "echo user-hook"))).toBe(true);
    expect(written.hooks.Stop.some((g) => g.hooks.some((h) => h.command.includes("--hold")))).toBe(false);
    expect(written.hooks.SessionStart.some((g) => g.hooks.some((h) => h.command.includes("hook SessionStart --cli auto --listen")))).toBe(true);
    expect(written.hooks.SessionStart.some((g) => g.hooks.some((h) => h.asyncRewake === true && h.command.includes("--listen")))).toBe(true);

    // Run again -> idempotent (no changes)
    const p2 = Bun.spawn(["bun", cliPath, "install", "claude", "--scope", "home"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmpHome },
    });
    const out2 = await new Response(p2.stdout).text();
    expect(await p2.exited).toBe(0);
    expect(out2).toContain("no changes");

    // Different talky entry -> refuses without --replace, succeeds with --replace
    written.hooks.SessionStart = [{ hooks: [{ type: "command", command: "talky join --hook --cli claude" }] }];
    fs.writeFileSync(settingsPath, JSON.stringify(written));
    const pDiff = Bun.spawn(["bun", cliPath, "install", "claude", "--scope", "home"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmpHome },
    });
    expect(await pDiff.exited).toBe(1);
    const pRep = Bun.spawn(["bun", cliPath, "install", "claude", "--replace", "--scope", "home"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmpHome },
    });
    expect(await pRep.exited).toBe(0);

    // Uninstall removes only talky entries, keeps user hook and theme
    const pUn = Bun.spawn(["bun", cliPath, "uninstall", "claude", "--scope", "home"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmpHome },
    });
    expect(await pUn.exited).toBe(0);
    const afterUn = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as typeof written;
    expect(afterUn.theme).toBe("dark");
    expect(afterUn.hooks.Stop).toHaveLength(2);
    expect(afterUn.hooks.Stop[0].hooks[0].command).toBe("echo user-hook");
    expect(afterUn.hooks.Stop[1].hooks[0].command).toBe("python custom-hook.py join --hook");
    expect(afterUn.hooks.SessionStart).toBeUndefined();
  });

  test("DISC-24: unparseable JSON settings file is refused and untouched", async () => {
    const geminiDir = path.join(tmpHome, ".gemini");
    const settingsPath = path.join(geminiDir, "settings.json");
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.writeFileSync(settingsPath, "{ broken json");

    const proc = Bun.spawn(["bun", cliPath, "install", "gemini", "--scope", "home"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmpHome },
    });
    expect(await proc.exited).toBe(1);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe("{ broken json");
  });

  test("DISC-23, DISC-24: codex installs to .codex/hooks.json and grok shares .claude/settings.json idempotently", async () => {
    const pCodex = Bun.spawn(["bun", cliPath, "install", "codex", "--scope", "home"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmpHome },
    });
    expect(await pCodex.exited).toBe(0);
    const codexWritten = JSON.parse(fs.readFileSync(path.join(tmpHome, ".codex/hooks.json"), "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(codexWritten.hooks.SessionStart.some((g) => g.hooks.some((h) => h.command.includes("hook SessionStart --cli codex")))).toBe(true);
    expect(codexWritten.hooks.Stop.some((g) => g.hooks.some((h) => h.command.includes("--hold")))).toBe(true);

    const pClaude = Bun.spawn(["bun", cliPath, "install", "claude", "--scope", "home"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmpHome },
    });
    expect(await pClaude.exited).toBe(0);
    const claudeRaw1 = fs.readFileSync(path.join(tmpHome, ".claude/settings.json"), "utf8");
    const claudeWritten = JSON.parse(claudeRaw1) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(claudeWritten.hooks.SessionStart.length).toBe(1);
    expect(claudeWritten.hooks.SessionStart[0]?.hooks.length).toBe(1);
    expect(claudeWritten.hooks.SessionStart[0]?.hooks[0]?.command).toContain("hook SessionStart --cli auto --listen");
    expect(claudeWritten.hooks.SessionStart[0]?.hooks[0]?.asyncRewake).toBe(true);
    expect(claudeWritten.hooks.Stop.some((g) => g.hooks.some((h) => h.command.includes("hook Stop --cli auto --listen")))).toBe(true);

    const pGrok = Bun.spawn(["bun", cliPath, "install", "grok", "--scope", "home"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmpHome },
    });
    const grokOut = await new Response(pGrok.stdout).text();
    expect(await pGrok.exited).toBe(0);
    expect(grokOut).toContain(".claude/settings.json");
    expect(fs.existsSync(path.join(tmpHome, ".grok/hooks.json"))).toBe(false);
    expect(fs.readFileSync(path.join(tmpHome, ".claude/settings.json"), "utf8")).toBe(claudeRaw1);

    // Uninstall grok while claude remains installed -> shared hooks stay
    const uGrok = Bun.spawn(["bun", cliPath, "uninstall", "grok", "--scope", "home"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmpHome },
    });
    expect(await uGrok.exited).toBe(0);
    const afterUGrok = JSON.parse(fs.readFileSync(path.join(tmpHome, ".claude/settings.json"), "utf8")) as {
      hooks?: Record<string, unknown[]>;
    };
    expect(afterUGrok.hooks?.SessionStart?.length).toBeGreaterThan(0);

    // Uninstall claude (last remaining CLI for that file) -> hooks removed
    const uClaude = Bun.spawn(["bun", cliPath, "uninstall", "claude", "--scope", "home"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmpHome },
    });
    expect(await uClaude.exited).toBe(0);
    const afterUClaude = JSON.parse(fs.readFileSync(path.join(tmpHome, ".claude/settings.json"), "utf8")) as {
      hooks?: Record<string, unknown[]>;
    };
    expect(afterUClaude.hooks?.SessionStart).toBeUndefined();
    expect(JSON.stringify(afterUClaude.hooks || {})).not.toContain("talky");
  });

  test("DISC-24: install --dry-run prints before/after talky entries only and writes nothing", async () => {
    const dryHome = fs.mkdtempSync(path.join(os.tmpdir(), "talky-dry-"));
    try {
      const settingsPath = path.join(dryHome, ".claude", "settings.json");
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      const initial = JSON.stringify(
        {
          theme: "secret-theme",
          hooks: {
            Stop: [{ hooks: [{ type: "command", command: "echo private-user-hook" }] }],
            SessionStart: [{ hooks: [{ type: "command", command: "talky join --hook --cli claude" }] }],
          },
        },
        null,
        2,
      );
      fs.writeFileSync(settingsPath, initial, "utf8");

      const p = Bun.spawn(["bun", cliPath, "install", "claude", "--dry-run", "--scope", "home"], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOME: dryHome, TALKYAI_HOME: path.join(dryHome, ".talkyai") },
      });
      const out = await new Response(p.stdout).text();
      expect(await p.exited).toBe(0);
      expect(out).toContain("Before (talky entries only):");
      expect(out).toContain("After (talky entries only):");
      expect(out).toContain("talky join --hook");
      expect(out).toContain("asyncRewake");
      expect(out).toContain("--listen");
      expect(out).not.toContain("secret-theme");
      expect(out).not.toContain("private-user-hook");
      expect(fs.readFileSync(settingsPath, "utf8")).toBe(initial);
      expect(fs.existsSync(path.join(dryHome, ".talkyai", "installed.json"))).toBe(false);
    } finally {
      fs.rmSync(dryHome, { recursive: true, force: true });
    }
  });

  test("DISC-25: agy manages only its named flat hook block", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-agy-"));
    const settingsPath = path.join(home, ".gemini", "config", "hooks.json");
    try {
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      const other = { Stop: [{ type: "command", command: "echo other" }] };
      fs.writeFileSync(settingsPath, JSON.stringify({ other }));

      const first = await invoke(home, "install", "agy");
      expect(first.code).toBe(0);
      const installed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, any>;
      expect(installed.other).toEqual(other);
      expect(installed.talkyai.SessionStart[0].command).toContain("hook SessionStart --cli agy");
      expect(installed.talkyai.PreInvocation[0].command).toContain("hook PreInvocation --cli agy");
      expect(installed.talkyai.Stop[0]).toMatchObject({ type: "command", timeout: 30 });
      expect(installed.talkyai.Stop[0].command).toContain("hook Stop --cli agy --hold");

      const unchanged = fs.readFileSync(settingsPath, "utf8");
      expect((await invoke(home, "install", "agy")).stdout).toContain("no changes");
      expect(fs.readFileSync(settingsPath, "utf8")).toBe(unchanged);

      installed.talkyai.PreInvocation[0].command = "echo old-talky";
      fs.writeFileSync(settingsPath, JSON.stringify(installed));
      const beforeReplace = fs.readFileSync(settingsPath, "utf8");
      const diff = await invoke(home, "install", "agy");
      expect(diff.code).toBe(1);
      expect(diff.stderr).toContain("--replace");
      expect(diff.stderr).toContain("existing:");
      expect(diff.stderr).toContain("echo old-talky");
      expect(diff.stderr).toContain("desired:");
      expect(diff.stderr).toContain("hook PreInvocation --cli agy");
      expect(fs.readFileSync(settingsPath, "utf8")).toBe(beforeReplace);

      const dry = await invoke(home, "install", "agy", "--dry-run");
      expect(dry.code).toBe(0);
      expect(dry.stdout).toContain("Before (talkyai block only):");
      expect(dry.stdout).toContain("echo old-talky");
      expect(dry.stdout).not.toContain("echo other");
      expect(fs.readFileSync(settingsPath, "utf8")).toBe(beforeReplace);

      expect((await invoke(home, "install", "agy", "--replace")).code).toBe(0);
      expect((await invoke(home, "uninstall", "agy")).code).toBe(0);
      const uninstalled = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      expect(uninstalled.other).toEqual(other);
      expect(uninstalled.talkyai).toBeUndefined();

      fs.writeFileSync(settingsPath, "{ broken json");
      expect((await invoke(home, "install", "agy")).code).toBe(1);
      expect(fs.readFileSync(settingsPath, "utf8")).toBe("{ broken json");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("DISC-24, DISC-25: vibe manages only its named TOML hook blocks", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-vibe-"));
    const vibeHome = path.join(home, "custom-vibe"), settingsPath = path.join(vibeHome, "hooks.toml");
    const user = '# keep this comment\n[[hooks]]\nname = "private-user-hook"\ntype = "pre_agent"\ncommand = "echo private-user-hook"\n';
    const run = async (...args: string[]) => {
      const scoped = args.some((arg) => arg === "--scope" || arg.startsWith("--scope=")) ? args : [...args, "--scope", "home"];
      const proc = Bun.spawn(["bun", cliPath, ...scoped], {
        stdout: "pipe", stderr: "pipe",
        env: { ...process.env, HOME: home, VIBE_HOME: vibeHome, TALKYAI_HOME: path.join(home, ".talkyai") },
      });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { stdout, stderr, code };
    };
    try {
      fs.mkdirSync(vibeHome, { recursive: true }); fs.writeFileSync(settingsPath, user);
      const first = await run("install", "vibe");
      expect(first.code).toBe(0);
      const installed = fs.readFileSync(settingsPath, "utf8");
      expect(installed.startsWith(user)).toBe(true);
      const parsed = (Bun as any).TOML.parse(installed).hooks as Array<Record<string, unknown>>;
      expect(parsed).toHaveLength(6);
      expect(parsed.slice(1).map((hook) => hook.name)).toEqual([
        "talkyai-session-start", "talkyai-pre-agent", "talkyai-post-tool", "talkyai-post-agent", "talkyai-session-end",
      ]);
      expect(parsed[1]).toMatchObject({ type: "session_start" });
      expect(parsed[1].command).toContain("hook session_start --cli vibe");
      expect(parsed[2].command).toContain("hook pre_agent --cli vibe");
      expect(parsed[3].command).toContain("hook post_tool --cli vibe");
      expect(parsed[4]).toMatchObject({ type: "post_agent", timeout: 35 });
      expect(parsed[4].command).toContain("hook post_agent --cli vibe --hold");
      expect(parsed[5].command).toContain("hook session_end --cli vibe");

      expect((await run("install", "vibe")).stdout).toContain("no changes");
      expect(fs.readFileSync(settingsPath, "utf8")).toBe(installed);

      const stale = installed.replace("hook session_start --cli vibe", "hook session_start --cli old-vibe");
      fs.writeFileSync(settingsPath, stale);
      const diff = await run("install", "vibe");
      expect(diff.code).toBe(1);
      expect(diff.stderr).toContain("existing:");
      expect(diff.stderr).toContain("old-vibe");
      expect(diff.stderr).toContain("desired:");
      expect(diff.stderr).toContain("hook session_start --cli vibe");
      expect(fs.readFileSync(settingsPath, "utf8")).toBe(stale);

      const dry = await run("install", "vibe", "--dry-run");
      expect(dry.code).toBe(0);
      expect(dry.stdout).toContain("Before (talky blocks only):");
      expect(dry.stdout).toContain("old-vibe");
      expect(dry.stdout).toContain("After (talky blocks only):");
      expect(dry.stdout).not.toContain("private-user-hook");
      expect(fs.readFileSync(settingsPath, "utf8")).toBe(stale);

      expect((await run("install", "vibe", "--replace")).code).toBe(0);
      const valid = fs.readFileSync(settingsPath, "utf8");
      expect(valid).not.toContain("old-vibe");
      fs.writeFileSync(settingsPath, "[[hooks]\nname = broken");
      expect((await run("install", "vibe")).code).toBe(1);
      expect(fs.readFileSync(settingsPath, "utf8")).toBe("[[hooks]\nname = broken");

      fs.writeFileSync(settingsPath, valid);
      expect((await run("uninstall", "vibe")).code).toBe(0);
      expect(fs.readFileSync(settingsPath, "utf8")).toBe(user);
      expect(JSON.parse(fs.readFileSync(path.join(home, ".talkyai", "installed.json"), "utf8"))).not.toContain("vibe");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("native cursor-agent writes .cursor/hooks.json and preserves user hooks", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-cursor-native-"));
    const file = path.join(home, ".cursor", "hooks.json");
    const env = { TALKY_CURSOR_HOOKS: "native" };
    const user = "echo keep-cursor-user";
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const seeded = { version: 2, keep: true, hooks: { preToolUse: [{ command: "echo other-event" }], sessionStart: [{ command: user, timeout: 5 }] } };
      fs.writeFileSync(file, JSON.stringify(seeded));
      const before = fs.readFileSync(file, "utf8");
      const dry = await invoke(home, "install", "cursor-agent", "--dry-run", env);
      expect(dry.code).toBe(0);
      expect(dry.stdout).toContain("sessionStart");
      expect(dry.stdout).toContain("postToolUse");
      expect(dry.stdout).toContain("sessionEnd");
      expect(dry.stdout).not.toContain(user);
      expect(fs.readFileSync(file, "utf8")).toBe(before);
      expect(fs.existsSync(path.join(home, ".claude", "settings.json"))).toBe(false);

      const installed = await invoke(home, "install", "cursor-agent", env);
      expect(installed.code).toBe(0);
      expect(installed.stdout).toContain(".cursor/hooks.json");
      expect(installed.stdout).not.toContain("folder trust");
      const written = JSON.parse(fs.readFileSync(file, "utf8")) as {
        version: number; keep: boolean;
        hooks: Record<string, Array<{ command: string; timeout?: number }>>;
      };
      expect(written.version).toBe(2);
      expect(written.keep).toBe(true);
      expect(written.hooks.preToolUse).toEqual([{ command: "echo other-event" }]);
      expect(written.hooks.sessionStart.map((h) => h.command)).toContain(user);
      for (const event of ["sessionStart", "postToolUse", "sessionEnd"]) {
        const talky = written.hooks[event].map((h) => h.command).filter((c) => c.includes("hooks/talky"));
        expect(talky).toHaveLength(1);
        expect(talky[0]).toContain(`hook ${event} --cli cursor-agent`);
        expect(talky[0]).not.toContain("--listen");
        expect(talky[0]).not.toContain("--hold");
      }
      expect(fs.existsSync(path.join(home, ".claude", "settings.json"))).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(home, ".talkyai", "installed.json"), "utf8"))).toContain("cursor-agent#native");

      const again = await invoke(home, "install", "cursor-agent", env);
      expect(again.code).toBe(0);
      expect(again.stdout).toContain("no changes");

      written.hooks.sessionStart = written.hooks.sessionStart.map((h) => h.command.includes("hooks/talky") ? { command: h.command + " --hold" } : h);
      fs.writeFileSync(file, JSON.stringify(written));
      const stale = fs.readFileSync(file, "utf8");
      const refused = await invoke(home, "install", "cursor-agent", env);
      expect(refused.code).toBe(1);
      expect(fs.readFileSync(file, "utf8")).toBe(stale);
      const replaced = await invoke(home, "install", "cursor-agent", "--replace", env);
      expect(replaced.code).toBe(0);
      const fixed = JSON.parse(fs.readFileSync(file, "utf8")) as typeof written;
      expect(fixed.hooks.sessionStart.some((h) => h.command.includes("--hold"))).toBe(false);
      expect(fixed.hooks.sessionStart.map((h) => h.command)).toContain(user);

      expect((await invoke(home, "uninstall", "cursor-agent", env)).code).toBe(0);
      const after = JSON.parse(fs.readFileSync(file, "utf8")) as typeof written;
      expect(after.version).toBe(2);
      expect(after.keep).toBe(true);
      expect(after.hooks.preToolUse).toEqual([{ command: "echo other-event" }]);
      expect(after.hooks.sessionStart).toEqual([{ command: user, timeout: 5 }]);
      expect(after.hooks.postToolUse).toBeUndefined();
      expect(JSON.stringify(after)).not.toContain("hooks/talky");
      expect(JSON.parse(fs.readFileSync(path.join(home, ".talkyai", "installed.json"), "utf8"))).toEqual([]);

      fs.writeFileSync(file, "{ broken");
      const bad = await invoke(home, "install", "cursor-agent", env);
      expect(bad.code).toBe(1);
      expect(fs.readFileSync(file, "utf8")).toBe("{ broken");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("native cursor-agent does not share the Claude settings file", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-cursor-native-ref-"));
    const claude = path.join(home, ".claude", "settings.json");
    const cursor = path.join(home, ".cursor", "hooks.json");
    const env = { TALKY_CURSOR_HOOKS: "native" };
    try {
      expect((await invoke(home, "install", "claude")).code).toBe(0);
      const claudeRaw = fs.readFileSync(claude, "utf8");
      expect((await invoke(home, "install", "cursor-agent", env)).code).toBe(0);
      expect(fs.readFileSync(claude, "utf8")).toBe(claudeRaw);
      expect(JSON.parse(fs.readFileSync(cursor, "utf8")).version).toBe(1);
      expect((await invoke(home, "uninstall", "cursor-agent", env)).code).toBe(0);
      expect(fs.readFileSync(claude, "utf8")).toBe(claudeRaw);
      expect(JSON.stringify(JSON.parse(fs.readFileSync(cursor, "utf8")))).not.toContain("hooks/talky");
      expect(JSON.parse(fs.readFileSync(path.join(home, ".talkyai", "installed.json"), "utf8"))).toEqual(["claude"]);
      expect((await invoke(home, "uninstall", "claude")).code).toBe(0);
      expect(JSON.stringify(JSON.parse(fs.readFileSync(claude, "utf8")))).not.toContain("hook SessionStart");
      expect(fs.existsSync(cursor)).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("DISC-25: cursor-agent shares Claude hooks and uninstall refcounts them", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-cursor-agent-"));
    const settingsPath = path.join(home, ".claude", "settings.json");
    try {
      expect((await invoke(home, "install", "claude")).code).toBe(0);
      const claudeRaw = fs.readFileSync(settingsPath, "utf8");
      const cursor = await invoke(home, "install", "cursor-agent", { TALKY_CURSOR_HOOKS: "claude" });
      expect(cursor.code).toBe(0);
      expect(cursor.stdout).toContain("Grok 2.0.15 [unified]");
      expect(fs.readFileSync(settingsPath, "utf8")).toBe(claudeRaw);
      expect(fs.existsSync(path.join(home, ".cursor", "hooks.json"))).toBe(false);

      expect((await invoke(home, "uninstall", "cursor-agent", { TALKY_CURSOR_HOOKS: "claude" })).code).toBe(0);
      expect(JSON.stringify(JSON.parse(fs.readFileSync(settingsPath, "utf8")))).toContain("hook SessionStart");
      expect((await invoke(home, "uninstall", "claude")).code).toBe(0);
      expect(JSON.stringify(JSON.parse(fs.readFileSync(settingsPath, "utf8")))).not.toContain("hook SessionStart");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("uninstall ignores installed targets that use a different settings format", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-vibe-claude-"));
    try {
      expect((await invoke(home, "install", "vibe")).code).toBe(0);
      expect((await invoke(home, "install", "claude")).code).toBe(0);
      expect((await invoke(home, "uninstall", "claude")).code).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(home, ".talkyai", "installed.json"), "utf8"))).toEqual(["vibe"]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("DISC-24: uninstall preserves python /other/src/cli.ts hook Stop", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-foreign-hook-"));
    const settingsPath = path.join(home, ".claude", "settings.json");
    const foreign = "python /other/src/cli.ts hook Stop";
    const legacyOther = "bun /old/src/cli.ts join --hook --cli claude";
    try {
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify({
        hooks: { Stop: [{ hooks: [{ type: "command", command: foreign }, { type: "command", command: legacyOther }] }] },
      }));
      expect((await invoke(home, "install", "claude")).code).toBe(0);
      const mid = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> } };
      expect(JSON.stringify(mid.hooks.Stop)).toContain(foreign);
      expect(JSON.stringify(mid.hooks.Stop)).toContain(legacyOther);
      expect((await invoke(home, "uninstall", "claude")).code).toBe(0);
      const after = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as typeof mid;
      expect(after.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: foreign }, { type: "command", command: legacyOther }] }]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("uninstall preserves a user hook co-located with a talky hook", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-mixed-hook-"));
    const settingsPath = path.join(home, ".claude", "settings.json");
    try {
      expect((await invoke(home, "install", "claude")).code).toBe(0);
      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
        hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string }> }>>;
      };
      settings.hooks.SessionStart[0].hooks.push({ type: "command", command: "echo keep-user-hook" });
      fs.writeFileSync(settingsPath, JSON.stringify(settings));
      expect((await invoke(home, "uninstall", "claude")).code).toBe(0);
      const after = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as typeof settings;
      expect(after.hooks.SessionStart[0].hooks).toEqual([{ type: "command", command: "echo keep-user-hook" }]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("A10: uninstall keeps echo talky-hook.sh beside a talky Stop hook", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-echo-hook-"));
    const settingsPath = path.join(home, ".claude", "settings.json");
    try {
      expect((await invoke(home, "install", "claude")).code).toBe(0);
      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
        hooks: { Stop: Array<{ hooks: Array<{ type: string; command: string }> }> };
      };
      settings.hooks.Stop[0].hooks.push({ type: "command", command: "echo talky-hook.sh" });
      settings.hooks.Stop[0].hooks.push({ type: "command", command: "echo talky hook sessionStart --cli cursor-agent" });
      fs.writeFileSync(settingsPath, JSON.stringify(settings));
      const again = await invoke(home, "install", "claude");
      expect([again.code, again.stderr]).toEqual([0, ""]);
      const owned = `FOO=bar "${path.resolve(import.meta.dir, "../../hooks/talky")}" hook Stop --cli claude`;
      const mid = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as typeof settings;
      mid.hooks.Stop[0].hooks.push({ type: "command", command: owned });
      fs.writeFileSync(settingsPath, JSON.stringify(mid));
      expect((await invoke(home, "uninstall", "claude")).code).toBe(0);
      const after = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as typeof settings;
      expect(after.hooks.Stop.flatMap((group) => group.hooks.map((hook) => hook.command))).toEqual([
        "echo talky-hook.sh",
        "echo talky hook sessionStart --cli cursor-agent",
      ]);
      expect(JSON.stringify(after)).not.toContain(owned);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  test("cursor kind follows the recorded file and refuses a switch", async () => {
    expect(cursorKindOf("native", "/.grok/downloads/agent-host-1/cursor-agent", "darwin")).toBe("native");
    expect(cursorKindOf("claude", "/cursor-agent/versions/1/cursor-agent", "linux")).toBe("claude");
    expect(cursorKindOf(undefined, "/.grok/downloads/agent-host-1/cursor-agent", "linux")).toBe("claude");
    expect(cursorKindOf(undefined, "/opt/cursor-agent/versions/2026/cursor-agent", "darwin")).toBe("native");
    expect(cursorKindOf(undefined, "/tmp/bin/cursor-agent", "linux")).toBe("native");
    expect(cursorKindOf(undefined, "/tmp/bin/cursor-agent", "darwin")).toBe("claude");
    expect(cursorKindOf(undefined, "", "linux")).toBe("native");
    expect(cursorKindOf(undefined, "", "darwin")).toBe("claude");

    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-cursor-kind-"));
    const claude = path.join(home, ".claude", "settings.json");
    const cursor = path.join(home, ".cursor", "hooks.json");
    const state = path.join(home, ".talkyai", "installed.json");
    const list = () => JSON.parse(fs.readFileSync(state, "utf8")) as string[];
    try {
      expect((await invoke(home, "install", "claude")).code).toBe(0);
      const claudeRaw = fs.readFileSync(claude, "utf8");
      expect((await invoke(home, "install", "cursor-agent", { TALKY_CURSOR_HOOKS: "native" })).code).toBe(0);
      expect(list()).toEqual(["claude", "cursor-agent#native"]);
      const nativeRaw = fs.readFileSync(cursor, "utf8");
      const stateRaw = fs.readFileSync(state, "utf8");
      const switched = await invoke(home, "install", "cursor-agent", { TALKY_CURSOR_HOOKS: "claude" });
      expect(switched.code).toBe(1);
      expect(switched.stderr).toContain("different hook file");
      expect(fs.readFileSync(claude, "utf8")).toBe(claudeRaw);
      expect(fs.readFileSync(cursor, "utf8")).toBe(nativeRaw);
      expect(fs.readFileSync(state, "utf8")).toBe(stateRaw);
      expect((await invoke(home, "uninstall", "cursor-agent", { TALKY_CURSOR_HOOKS: "claude" })).code).toBe(0);
      expect(fs.readFileSync(claude, "utf8")).toBe(claudeRaw);
      expect(JSON.stringify(JSON.parse(fs.readFileSync(cursor, "utf8")))).not.toContain("hooks/talky");
      expect(list()).toEqual(["claude"]);

      expect((await invoke(home, "install", "cursor-agent", { TALKY_CURSOR_HOOKS: "claude" })).code).toBe(0);
      const sharedRaw = fs.readFileSync(claude, "utf8");
      const cursorKept = fs.readFileSync(cursor, "utf8");
      expect(list()).toEqual(["claude", "cursor-agent"]);
      const refuseNative = await invoke(home, "install", "cursor-agent", { TALKY_CURSOR_HOOKS: "native" });
      expect(refuseNative.code).toBe(1);
      expect(fs.readFileSync(claude, "utf8")).toBe(sharedRaw);
      expect(fs.readFileSync(cursor, "utf8")).toBe(cursorKept);
      expect(list()).toEqual(["claude", "cursor-agent"]);
      expect((await invoke(home, "uninstall", "cursor-agent", { TALKY_CURSOR_HOOKS: "native" })).code).toBe(0);
      expect(fs.readFileSync(claude, "utf8")).toBe(sharedRaw);
      expect(fs.readFileSync(cursor, "utf8")).toBe(cursorKept);
      expect(JSON.stringify(JSON.parse(sharedRaw))).toContain("hook SessionStart");
      expect(list()).toEqual(["claude"]);

      fs.writeFileSync(state, JSON.stringify(["claude", "cursor-agent", "cursor-agent#native"]) + "\n");
      const claudeBoth = fs.readFileSync(claude, "utf8");
      const cursorBoth = fs.readFileSync(cursor, "utf8");
      const stateBoth = fs.readFileSync(state, "utf8");
      for (const mode of ["native", "claude"]) {
        expect((await invoke(home, "install", "cursor-agent", { TALKY_CURSOR_HOOKS: mode })).code).toBe(1);
        expect((await invoke(home, "uninstall", "cursor-agent", { TALKY_CURSOR_HOOKS: mode })).code).toBe(1);
      }
      expect(fs.readFileSync(claude, "utf8")).toBe(claudeBoth);
      expect(fs.readFileSync(cursor, "utf8")).toBe(cursorBoth);
      expect(fs.readFileSync(state, "utf8")).toBe(stateBoth);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("cursor PATH chooses native after excluding Grok", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "talky-cursor-path-"));
    const place = (file: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "#!/bin/sh\nexit 0\n");
      fs.chmodSync(file, 0o755);
    };
    const run = async (home: string, binDir: string) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env, HOME: home, TALKYAI_HOME: path.join(home, ".talkyai"),
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
      };
      delete env.TALKY_CURSOR_HOOKS;
      const proc = Bun.spawn(["bun", cliPath, "install", "cursor-agent", "--scope", "home"], { env, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
      ]);
      return { stdout, stderr, code };
    };
    try {
      const versions = path.join(root, "cursor-agent", "versions", "2026.11.22");
      place(path.join(versions, "cursor-agent"));
      const nativeHome = path.join(root, "native-home");
      fs.mkdirSync(nativeHome);
      const native = await run(nativeHome, versions);
      expect(native.code, native.stderr).toBe(0);
      expect(fs.existsSync(path.join(nativeHome, ".cursor", "hooks.json"))).toBe(true);
      expect(fs.existsSync(path.join(nativeHome, ".claude", "settings.json"))).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(nativeHome, ".talkyai", "installed.json"), "utf8"))).toEqual(["cursor-agent#native"]);

      const grokReal = path.join(root, ".grok", "downloads", "agent-host-test", "agent-host");
      place(grokReal);
      const grokBin = path.join(root, "grok-bin");
      fs.mkdirSync(grokBin);
      fs.symlinkSync(grokReal, path.join(grokBin, "cursor-agent"));
      const grokHome = path.join(root, "grok-home");
      fs.mkdirSync(grokHome);
      const grok = await run(grokHome, grokBin);
      expect(grok.code, grok.stderr).toBe(0);
      expect(fs.existsSync(path.join(grokHome, ".cursor", "hooks.json"))).toBe(false);
      expect(fs.existsSync(path.join(grokHome, ".claude", "settings.json"))).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(grokHome, ".talkyai", "installed.json"), "utf8"))).toEqual(["cursor-agent"]);

      const plainBin = path.join(root, "plain-bin");
      place(path.join(plainBin, "cursor-agent"));
      const plainHome = path.join(root, "plain-home");
      fs.mkdirSync(plainHome);
      const plain = await run(plainHome, plainBin);
      expect(plain.code, plain.stderr).toBe(0);
      const plainNative = process.platform === "linux";
      expect(fs.existsSync(path.join(plainHome, ".cursor", "hooks.json"))).toBe(plainNative);
      expect(fs.existsSync(path.join(plainHome, ".claude", "settings.json"))).toBe(!plainNative);
      expect(JSON.parse(fs.readFileSync(path.join(plainHome, ".talkyai", "installed.json"), "utf8"))).toEqual([plainNative ? "cursor-agent#native" : "cursor-agent"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("native cursor keeps untouched entries and dry-run uninstall writes nothing", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-cursor-keep-"));
    const file = path.join(home, ".cursor", "hooks.json");
    const state = path.join(home, ".talkyai", "installed.json");
    const claude = path.join(home, ".claude", "settings.json");
    try {
      expect((await invoke(home, "install", "claude")).code).toBe(0);
      expect((await invoke(home, "install", "cursor-agent", { TALKY_CURSOR_HOOKS: "native" })).code).toBe(0);
      const snippet = "command=\"talky hook sessionStart --cli cursor-agent\"\necho \"$command\"";
      const written = JSON.parse(fs.readFileSync(file, "utf8")) as {
        version?: unknown; extra?: number; hooks: Record<string, unknown> & { sessionStart: Array<{ command: string }> };
      };
      written.version = "kept";
      written.hooks.sessionStart.push({ command: "echo talky hook sessionStart --cli cursor-agent" });
      written.hooks.sessionStart.push({ command: snippet });
      written.hooks.empty = [];
      written.hooks.meta = { note: "keep" };
      written.extra = 1;
      fs.writeFileSync(file, JSON.stringify(written));
      const cursorRaw = fs.readFileSync(file, "utf8");
      const stateRaw = fs.readFileSync(state, "utf8");
      const claudeRaw = fs.readFileSync(claude, "utf8");
      const dry = await invoke(home, "uninstall", "cursor-agent", "--dry-run", { TALKY_CURSOR_HOOKS: "claude" });
      expect(dry.code).toBe(0);
      expect(dry.stdout).toContain("Dry run");
      expect(dry.stdout).toContain(".cursor/hooks.json");
      expect(fs.readFileSync(file, "utf8")).toBe(cursorRaw);
      expect(fs.readFileSync(state, "utf8")).toBe(stateRaw);
      expect(fs.readFileSync(claude, "utf8")).toBe(claudeRaw);
      expect((await invoke(home, "uninstall", "cursor-agent", { TALKY_CURSOR_HOOKS: "claude" })).code).toBe(0);
      const after = JSON.parse(fs.readFileSync(file, "utf8")) as typeof written;
      expect(after.version).toBe("kept");
      expect(after.extra).toBe(1);
      expect(after.hooks.empty).toEqual([]);
      expect(after.hooks.meta).toEqual({ note: "keep" });
      expect(after.hooks.sessionStart).toEqual([
        { command: "echo talky hook sessionStart --cli cursor-agent" },
        { command: snippet },
      ]);
      expect(JSON.stringify(after)).not.toContain("hooks/talky");
      expect(JSON.parse(fs.readFileSync(state, "utf8"))).toEqual(["claude"]);

      const settings = JSON.parse(fs.readFileSync(claude, "utf8")) as {
        hooks: { Custom?: unknown[]; flag?: number; Stop: Array<{ hooks: Array<{ command: string }> }> };
      };
      settings.hooks.Custom = [];
      settings.hooks.flag = 1;
      settings.hooks.Stop[0].hooks.push({ type: "command", command: "echo talky hook sessionStart --cli cursor-agent" } as { command: string });
      settings.hooks.Stop[0].hooks.push({ type: "command", command: snippet } as { command: string });
      fs.writeFileSync(claude, JSON.stringify(settings));
      expect((await invoke(home, "uninstall", "claude")).code).toBe(0);
      const claudeAfter = JSON.parse(fs.readFileSync(claude, "utf8")) as typeof settings;
      expect(claudeAfter.hooks.Custom).toEqual([]);
      expect(claudeAfter.hooks.flag).toBe(1);
      expect(claudeAfter.hooks.Stop.flatMap((group) => group.hooks.map((hook) => hook.command))).toEqual([
        "echo talky hook sessionStart --cli cursor-agent",
        snippet,
      ]);
      expect(JSON.stringify(claudeAfter)).not.toContain("hooks/talky");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("native install refuses a non-array event without writing or recording", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-cursor-malformed-"));
    const file = path.join(home, ".cursor", "hooks.json");
    const state = path.join(home, ".talkyai", "installed.json");
    try {
      expect((await invoke(home, "install", "claude")).code).toBe(0);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const seeded = { version: "kept", keep: true, hooks: { sessionStart: { command: "echo no-array" }, preToolUse: [] } };
      fs.writeFileSync(file, JSON.stringify(seeded));
      const before = fs.readFileSync(file, "utf8");
      const stateBefore = fs.readFileSync(state, "utf8");
      const failed = await invoke(home, "install", "cursor-agent", { TALKY_CURSOR_HOOKS: "native" });
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("sessionStart");
      expect(failed.stderr).toContain("not a hook array");
      expect(fs.readFileSync(file, "utf8")).toBe(before);
      expect(fs.readFileSync(state, "utf8")).toBe(stateBefore);
      const again = await invoke(home, "install", "cursor-agent", { TALKY_CURSOR_HOOKS: "native" });
      expect(again.code).toBe(1);
      expect(again.stdout).not.toContain("already installed");
      expect(fs.readFileSync(file, "utf8")).toBe(before);
      expect(fs.readFileSync(state, "utf8")).toBe(stateBefore);

      fs.writeFileSync(file, JSON.stringify({ version: "kept", keep: true, hooks: { preToolUse: [{ command: "echo stay" }] } }));
      expect((await invoke(home, "install", "cursor-agent", { TALKY_CURSOR_HOOKS: "native" })).code).toBe(0);
      const written = JSON.parse(fs.readFileSync(file, "utf8")) as { version: unknown; keep: boolean; hooks: Record<string, Array<{ command: string }>> };
      expect(written.version).toBe("kept");
      expect(written.keep).toBe(true);
      expect(written.hooks.preToolUse).toEqual([{ command: "echo stay" }]);
      expect(written.hooks.sessionStart[0].command).toContain("hook sessionStart --cli cursor-agent");
      expect((await invoke(home, "uninstall", "cursor-agent", { TALKY_CURSOR_HOOKS: "native" })).code).toBe(0);
      const after = JSON.parse(fs.readFileSync(file, "utf8")) as typeof written;
      expect(after.version).toBe("kept");
      expect(after.keep).toBe(true);
      expect(after.hooks.preToolUse).toEqual([{ command: "echo stay" }]);
      expect(after.hooks.sessionStart).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(state, "utf8"))).toEqual(["claude"]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

});

describe("install --scope project|home", () => {
  const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
  const keep: string[] = [];
  afterAll(() => { for (const dir of keep) fs.rmSync(dir, { recursive: true, force: true }); });

  const make = (mode: "dir" | "file" | "none") => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "talky-scope-"));
    keep.push(root);
    const repo = path.join(root, "repo");
    const home = path.join(root, "home");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    if (mode === "dir") fs.mkdirSync(path.join(repo, ".git"));
    if (mode === "file") fs.writeFileSync(path.join(repo, ".git"), "gitdir: /tmp/talky-not-a-real-git\n");
    return { repo, home };
  };
  const run = async (cwd: string, home: string, args: string[], extra: Record<string, string> = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, TALKYAI_HOME: path.join(home, ".talkyai"), ...extra };
    if (!Object.prototype.hasOwnProperty.call(extra, "CODEX_HOME")) delete env.CODEX_HOME;
    if (!Object.prototype.hasOwnProperty.call(extra, "TALKY_CURSOR_HOOKS")) delete env.TALKY_CURSOR_HOOKS;
    const proc = Bun.spawn(["bun", cliPath, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    return { stdout, stderr, code };
  };

  test("--scope project writes only that CLI project file", async () => {
    const { repo, home } = make("dir");
    const homeInstalled = path.join(home, ".talkyai", "installed.json");
    const homeSettings = path.join(home, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(homeInstalled), { recursive: true });
    fs.mkdirSync(path.dirname(homeSettings), { recursive: true });
    const seeded = JSON.stringify(["keep"]) + "\n";
    fs.writeFileSync(homeInstalled, seeded);
    fs.writeFileSync(homeSettings, "{\"keep\":true}\n");

    const claude = await run(repo, home, ["install", "claude", "--scope", "project"]);
    expect(claude.code).toBe(0);
    const local = path.join(repo, ".claude", "settings.local.json");
    expect(JSON.stringify(JSON.parse(fs.readFileSync(local, "utf8")))).toContain("hook SessionStart --cli auto --listen");
    expect(fs.existsSync(path.join(repo, ".claude", "settings.json"))).toBe(false);
    expect(fs.readFileSync(homeSettings, "utf8")).toBe("{\"keep\":true}\n");
    expect(fs.readFileSync(homeInstalled, "utf8")).toBe(seeded);

    const grok = await run(repo, home, ["install", "grok", "--scope=project"]);
    expect(grok.code).toBe(0);
    expect(grok.stdout).toContain("folder trust");
    expect(grok.stdout).toContain("no changes");
    expect(fs.existsSync(path.join(home, ".grok", "hooks.json"))).toBe(false);

    const cursor = await run(repo, home, ["install", "cursor-agent", "--scope", "project"], { TALKY_CURSOR_HOOKS: "claude" });
    expect(cursor.code).toBe(0);
    expect(cursor.stdout).toContain("folder trust");
    expect(fs.existsSync(path.join(repo, ".cursor", "hooks.json"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".cursor", "hooks.json"))).toBe(false);

    const agy = await run(repo, home, ["install", "agy", "--scope", "project"]);
    expect(agy.code).toBe(0);
    const agyJson = JSON.parse(fs.readFileSync(path.join(repo, ".agents", "hooks.json"), "utf8")) as { talkyai: { Stop: Array<{ command: string; timeout: number }> } };
    expect(agyJson.talkyai.Stop[0].command).toContain("hook Stop --cli agy --hold");
    expect(agyJson.talkyai.Stop[0].timeout).toBe(30);
    expect(fs.existsSync(path.join(home, ".gemini", "config", "hooks.json"))).toBe(false);

    const gemini = await run(repo, home, ["install", "gemini", "--scope=project"]);
    expect(gemini.code).toBe(0);
    expect(JSON.stringify(JSON.parse(fs.readFileSync(path.join(repo, ".gemini", "settings.json"), "utf8")))).toContain("hook BeforeAgent --cli gemini");
    expect(fs.existsSync(path.join(home, ".gemini", "settings.json"))).toBe(false);

    const vibeHome = path.join(home, "vibe-sentinel");
    const vibe = await run(repo, home, ["install", "vibe", "--scope", "project"], { VIBE_HOME: vibeHome });
    expect(vibe.code).toBe(0);
    expect(vibe.stdout).toContain("vibe --trust");
    const toml = fs.readFileSync(path.join(repo, ".vibe", "hooks.toml"), "utf8");
    expect(toml).toContain("talkyai-post-agent");
    expect(toml).toContain("timeout = 35");
    expect(fs.existsSync(path.join(vibeHome, "hooks.toml"))).toBe(false);
    expect(fs.readFileSync(homeInstalled, "utf8")).toBe(seeded);

    const dryRoot = make("dir");
    const dry = await run(dryRoot.repo, dryRoot.home, ["install", "claude", "--dry-run", "--scope", "project"]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("Dry run");
    expect(fs.existsSync(path.join(dryRoot.repo, ".claude", "settings.local.json"))).toBe(false);
    expect(fs.existsSync(path.join(dryRoot.home, ".talkyai", "installed.json"))).toBe(false);
  });

  test("native cursor-agent project scope writes only .cursor/hooks.json", async () => {
    const { repo, home } = make("dir");
    const env = { TALKY_CURSOR_HOOKS: "native" };
    const file = path.join(repo, ".cursor", "hooks.json");
    const seeded = JSON.stringify(["keep"]) + "\n";
    fs.mkdirSync(path.join(home, ".talkyai"), { recursive: true });
    fs.writeFileSync(path.join(home, ".talkyai", "installed.json"), seeded);
    const dry = await run(repo, home, ["install", "cursor-agent", "--dry-run", "--scope", "project"], env);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("sessionStart");
    expect(fs.existsSync(file)).toBe(false);
    const installed = await run(repo, home, ["install", "cursor-agent", "--scope", "project"], env);
    expect(installed.code).toBe(0);
    expect(installed.stdout).not.toContain("folder trust");
    expect(installed.stdout).toContain(".cursor/hooks.json");
    const written = JSON.parse(fs.readFileSync(file, "utf8")) as { version: number; hooks: Record<string, Array<{ command: string }>> };
    expect(written.version).toBe(1);
    expect(written.hooks.sessionStart[0].command).toContain("hook sessionStart --cli cursor-agent");
    expect(written.hooks.postToolUse[0].command).toContain("hook postToolUse --cli cursor-agent");
    expect(written.hooks.sessionEnd[0].command).toContain("hook sessionEnd --cli cursor-agent");
    expect(fs.existsSync(path.join(home, ".cursor", "hooks.json"))).toBe(false);
    expect(fs.existsSync(path.join(repo, ".claude", "settings.local.json"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".claude", "settings.json"))).toBe(false);
    expect(fs.readFileSync(path.join(home, ".talkyai", "installed.json"), "utf8")).toBe(seeded);
    written.hooks.preToolUse = [{ command: "echo project-user" }];
    fs.writeFileSync(file, JSON.stringify(written));
    expect((await run(repo, home, ["uninstall", "cursor-agent", "--scope", "project"], env)).code).toBe(0);
    const after = JSON.parse(fs.readFileSync(file, "utf8")) as typeof written;
    expect(after.version).toBe(1);
    expect(after.hooks.preToolUse).toEqual([{ command: "echo project-user" }]);
    expect(after.hooks.sessionStart).toBeUndefined();
    expect(fs.readFileSync(path.join(home, ".talkyai", "installed.json"), "utf8")).toBe(seeded);
  });

  test("default scope is project inside a checkout, including a .git file and a nested directory", async () => {
    const dir = make("dir");
    const nested = path.join(dir.repo, "nested", "dir");
    fs.mkdirSync(nested, { recursive: true });
    const first = await run(nested, dir.home, ["install", "claude"]);
    expect(first.code).toBe(0);
    expect(fs.existsSync(path.join(dir.repo, ".claude", "settings.local.json"))).toBe(true);
    expect(fs.existsSync(path.join(nested, ".claude", "settings.local.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir.home, ".claude", "settings.json"))).toBe(false);

    const file = make("file");
    const second = await run(file.repo, file.home, ["install", "claude"]);
    expect(second.code).toBe(0);
    expect(fs.existsSync(path.join(file.repo, ".claude", "settings.local.json"))).toBe(true);
    expect(fs.existsSync(path.join(file.home, ".talkyai", "installed.json"))).toBe(false);
  });

  test("default scope is home outside a git repository", async () => {
    const { repo, home } = make("none");
    const result = await run(repo, home, ["install", "claude"]);
    expect(result.code).toBe(0);
    expect(fs.existsSync(path.join(home, ".claude", "settings.json"))).toBe(true);
    expect(fs.existsSync(path.join(repo, ".claude", "settings.local.json"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(home, ".talkyai", "installed.json"), "utf8"))).toContain("claude");
  });

  test("codex is home only inside a repository and installs with --scope home", async () => {
    const { repo, home } = make("dir");
    const plain = await run(repo, home, ["install", "codex"]);
    expect(plain.code).toBe(1);
    expect(plain.stderr).toContain("codex: home only (Codex 0.177.3 has no project hook file; re-run with --scope home)");
    const flagged = await run(repo, home, ["install", "codex", "--scope", "project"]);
    expect(flagged.code).toBe(1);
    expect(flagged.stderr).toContain("home only");
    expect(fs.existsSync(path.join(repo, ".codex"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".codex", "hooks.json"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".talkyai", "installed.json"))).toBe(false);

    const codexHome = path.join(home, "codex-home");
    const ok = await run(repo, home, ["install", "codex", "--scope=home"], { CODEX_HOME: codexHome });
    expect(ok.code).toBe(0);
    const hooks = JSON.parse(fs.readFileSync(path.join(codexHome, "hooks.json"), "utf8")) as { hooks: Record<string, unknown> };
    expect(JSON.stringify(hooks)).toContain("hook SessionStart --cli codex");
    expect(JSON.stringify(hooks.hooks.Stop)).toContain("--hold");
    expect(fs.existsSync(path.join(home, ".codex", "hooks.json"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(home, ".talkyai", "installed.json"), "utf8"))).toContain("codex");

    const outside = make("none");
    expect((await run(outside.repo, outside.home, ["install", "codex"])).code).toBe(0);
    expect(fs.existsSync(path.join(outside.home, ".codex", "hooks.json"))).toBe(true);
  });

  test("--scope project outside a repository and unknown scope values fail", async () => {
    const { repo, home } = make("none");
    const missing = await run(repo, home, ["install", "claude", "--scope", "project"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("No git repository found for the working directory; re-run with --scope home");
    for (const args of [
      ["install", "claude", "--scope"],
      ["install", "claude", "--scope="],
      ["install", "claude", "--scope", "nope"],
      ["install", "claude", "--scope=nope"],
      ["uninstall", "claude", "--scope", "sideways"],
    ]) {
      const bad = await run(repo, home, args);
      expect(bad.code).toBe(1);
      expect(bad.stderr).toContain("Invalid --scope");
    }
    expect(fs.existsSync(path.join(home, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".talkyai", "installed.json"))).toBe(false);
  });

  test("uninstall --scope project keeps user hooks and leaves the home files alone", async () => {
    const { repo, home } = make("dir");
    const local = path.join(repo, ".claude", "settings.local.json");
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(local, JSON.stringify({
      theme: "dark",
      hooks: { Stop: [{ hooks: [{ type: "command", command: "echo user-hook" }] }] },
    }));
    const homeSettings = path.join(home, ".claude", "settings.json");
    const homeList = path.join(home, ".talkyai", "installed.json");
    fs.mkdirSync(path.dirname(homeSettings), { recursive: true });
    fs.mkdirSync(path.dirname(homeList), { recursive: true });
    const seeded = JSON.stringify(["claude"]) + "\n";
    fs.writeFileSync(homeSettings, "{\"keep\":true}\n");
    fs.writeFileSync(homeList, seeded);

    expect((await run(repo, home, ["install", "claude", "--scope", "project"])).code).toBe(0);
    const mid = JSON.parse(fs.readFileSync(local, "utf8")) as { hooks: Record<string, unknown> };
    expect(JSON.stringify(mid)).toContain("echo user-hook");
    expect(JSON.stringify(mid)).toContain("hook SessionStart");
    expect((await run(repo, home, ["uninstall", "claude", "--scope", "project"])).code).toBe(0);
    const after = JSON.parse(fs.readFileSync(local, "utf8")) as { theme: string; hooks: { Stop: unknown; SessionStart?: unknown } };
    expect(after.theme).toBe("dark");
    expect(after.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: "echo user-hook" }] }]);
    expect(after.hooks.SessionStart).toBeUndefined();
    expect(fs.readFileSync(homeSettings, "utf8")).toBe("{\"keep\":true}\n");
    expect(fs.readFileSync(homeList, "utf8")).toBe(seeded);

    expect((await run(repo, home, ["install", "gemini", "--scope", "project"])).code).toBe(0);
    expect((await run(repo, home, ["uninstall", "gemini", "--scope", "project"])).code).toBe(0);
    expect((JSON.parse(fs.readFileSync(path.join(repo, ".gemini", "settings.json"), "utf8")) as { hooks?: unknown }).hooks).toBeUndefined();

    const agyPath = path.join(repo, ".agents", "hooks.json");
    fs.mkdirSync(path.dirname(agyPath), { recursive: true });
    fs.writeFileSync(agyPath, JSON.stringify({ other: { Stop: [{ type: "command", command: "echo other" }] } }));
    expect((await run(repo, home, ["install", "agy", "--scope", "project"])).code).toBe(0);
    expect((await run(repo, home, ["uninstall", "agy", "--scope", "project"])).code).toBe(0);
    const agy = JSON.parse(fs.readFileSync(agyPath, "utf8")) as { other: unknown; talkyai?: unknown };
    expect(agy.other).toEqual({ Stop: [{ type: "command", command: "echo other" }] });
    expect(agy.talkyai).toBeUndefined();

    const user = "[[hooks]]\nname = \"private-user-hook\"\ntype = \"pre_agent\"\ncommand = \"echo private-user-hook\"\n";
    const tomlPath = path.join(repo, ".vibe", "hooks.toml");
    fs.mkdirSync(path.dirname(tomlPath), { recursive: true });
    fs.writeFileSync(tomlPath, user);
    expect((await run(repo, home, ["install", "vibe", "--scope", "project"])).code).toBe(0);
    expect((await run(repo, home, ["uninstall", "vibe", "--scope", "project"])).code).toBe(0);
    expect(fs.readFileSync(tomlPath, "utf8")).toBe(user);
    expect(fs.readFileSync(homeList, "utf8")).toBe(seeded);
  });

  test("project cursor uninstall honors an explicit file and sole native hooks", async () => {
    const nativeOf = (repo: string) => path.join(repo, ".cursor", "hooks.json");
    const claudeOf = (repo: string) => path.join(repo, ".claude", "settings.local.json");
    const talkyGone = (file: string) => expect(JSON.stringify(JSON.parse(fs.readFileSync(file, "utf8")))).not.toContain("hooks/talky");
    const place = (file: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "#!/bin/sh\nexit 0\n");
      fs.chmodSync(file, 0o755);
    };
    const cursorPath = (repo: string, kind: "native" | "grok") => {
      const root = path.dirname(repo);
      const dir = kind === "native" ? path.join(root, "cursor-agent", "versions", "2026") : path.join(root, "grok-bin");
      if (kind === "native") place(path.join(dir, "cursor-agent"));
      else {
        const real = path.join(root, ".grok", "downloads", "agent-host-test", "agent-host");
        place(real);
        fs.mkdirSync(dir, { recursive: true });
        fs.symlinkSync(real, path.join(dir, "cursor-agent"));
      }
      return { PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}` };
    };
    const liveKind = async (extra: Record<string, string>) => {
      const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
      delete env.TALKY_CURSOR_HOOKS;
      const spec = path.resolve(import.meta.dir, "../../src/commands/install.ts");
      const proc = Bun.spawn(["bun", "-e", `import { cursorHookKind } from ${JSON.stringify(spec)}; console.log(cursorHookKind())`], { env, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, stderr).toBe(0);
      return stdout.trim();
    };

    const nativeOnly = make("dir");
    fs.mkdirSync(path.join(nativeOnly.home, ".talkyai"), { recursive: true });
    const misleading = JSON.stringify(["cursor-agent"]) + "\n";
    fs.writeFileSync(path.join(nativeOnly.home, ".talkyai", "installed.json"), misleading);
    expect((await run(nativeOnly.repo, nativeOnly.home, ["install", "cursor-agent", "--scope", "project"], { TALKY_CURSOR_HOOKS: "native" })).code).toBe(0);
    expect(fs.existsSync(claudeOf(nativeOnly.repo))).toBe(false);
    const grokPath = cursorPath(nativeOnly.repo, "grok");
    expect(await liveKind(grokPath)).toBe("claude");
    expect((await run(nativeOnly.repo, nativeOnly.home, ["uninstall", "cursor-agent", "--scope", "project"], grokPath)).code).toBe(0);
    talkyGone(nativeOf(nativeOnly.repo));
    expect(fs.existsSync(claudeOf(nativeOnly.repo))).toBe(false);
    expect(fs.readFileSync(path.join(nativeOnly.home, ".talkyai", "installed.json"), "utf8")).toBe(misleading);

    const claudeOnly = make("dir");
    expect((await run(claudeOnly.repo, claudeOnly.home, ["install", "cursor-agent", "--scope", "project"], { TALKY_CURSOR_HOOKS: "claude" })).code).toBe(0);
    expect(fs.existsSync(nativeOf(claudeOnly.repo))).toBe(false);
    const claudeRaw = fs.readFileSync(claudeOf(claudeOnly.repo), "utf8");
    const nativePath = cursorPath(claudeOnly.repo, "native");
    expect(await liveKind(nativePath)).toBe("native");
    const refused = await run(claudeOnly.repo, claudeOnly.home, ["uninstall", "cursor-agent", "--scope", "project"], nativePath);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("TALKY_CURSOR_HOOKS=claude");
    expect(fs.readFileSync(claudeOf(claudeOnly.repo), "utf8")).toBe(claudeRaw);
    expect(fs.existsSync(nativeOf(claudeOnly.repo))).toBe(false);
    expect(fs.existsSync(path.join(claudeOnly.home, ".talkyai", "installed.json"))).toBe(false);
    expect(claudeRaw).toContain("hooks/talky");

    const both = make("dir");
    expect((await run(both.repo, both.home, ["install", "claude", "--scope", "project"])).code).toBe(0);
    expect((await run(both.repo, both.home, ["install", "cursor-agent", "--scope", "project"], { TALKY_CURSOR_HOOKS: "native" })).code).toBe(0);
    fs.mkdirSync(path.join(both.home, ".talkyai"), { recursive: true });
    fs.writeFileSync(path.join(both.home, ".talkyai", "installed.json"), misleading);
    const nativeRaw = fs.readFileSync(nativeOf(both.repo), "utf8");
    const sharedRaw = fs.readFileSync(claudeOf(both.repo), "utf8");
    const ambiguous = await run(both.repo, both.home, ["uninstall", "cursor-agent", "--scope", "project"]);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stderr).toContain("TALKY_CURSOR_HOOKS=native");
    expect(ambiguous.stderr).toContain("TALKY_CURSOR_HOOKS=claude");
    expect(fs.readFileSync(nativeOf(both.repo), "utf8")).toBe(nativeRaw);
    expect(fs.readFileSync(claudeOf(both.repo), "utf8")).toBe(sharedRaw);
    expect(fs.readFileSync(path.join(both.home, ".talkyai", "installed.json"), "utf8")).toBe(misleading);
    expect((await run(both.repo, both.home, ["uninstall", "cursor-agent", "--scope", "project"], { TALKY_CURSOR_HOOKS: "native" })).code).toBe(0);
    talkyGone(nativeOf(both.repo));
    const nativeAfter = fs.readFileSync(nativeOf(both.repo), "utf8");
    expect(fs.readFileSync(claudeOf(both.repo), "utf8")).toBe(sharedRaw);
    expect((await run(both.repo, both.home, ["uninstall", "cursor-agent", "--scope", "project"], { TALKY_CURSOR_HOOKS: "native" })).code).toBe(0);
    expect(fs.readFileSync(nativeOf(both.repo), "utf8")).toBe(nativeAfter);
    expect(fs.readFileSync(claudeOf(both.repo), "utf8")).toBe(sharedRaw);
    expect(fs.readFileSync(path.join(both.home, ".talkyai", "installed.json"), "utf8")).toBe(misleading);

    const broken = make("dir");
    expect((await run(broken.repo, broken.home, ["install", "claude", "--scope", "project"])).code).toBe(0);
    const kept = fs.readFileSync(claudeOf(broken.repo), "utf8");
    const badFile = nativeOf(broken.repo);
    fs.mkdirSync(path.dirname(badFile), { recursive: true });
    const badRaw = "{";
    fs.writeFileSync(badFile, badRaw);
    const closed = await run(broken.repo, broken.home, ["uninstall", "cursor-agent", "--scope", "project"]);
    expect(closed.code).toBe(1);
    expect(closed.stderr).toContain("unparseable");
    expect(fs.readFileSync(claudeOf(broken.repo), "utf8")).toBe(kept);
    expect(fs.readFileSync(badFile, "utf8")).toBe(badRaw);
  });
});
