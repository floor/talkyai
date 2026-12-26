import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const repo = path.resolve(import.meta.dir, "../..");
const cli = path.join(repo, "src/cli.ts");
const hook = path.resolve(repo, "hooks/talky");
const BANNED = ["SUPERSECRETKEY", "SUPERSECRETTOKEN", "SUPERSECRETENV", "SUPERSECRETHEADERS", "SUPERSECRETARGS", "SUPERSECRETURL", "SUPERSECRETAUTH", "SUPERSECRETPROMPT", "SUPERSECRETCMD", "SUPERSECRETPROFILE", "SUPERSECRETMD", "SUPERSECRETOFFLINE", "SUPERSECRETREMOTE", "SUPERSECRETOWNER", "SUPERSECRETGHOST", "SUPERSECRETINSTALLED", "legacy-model-name", "decoy-active-model", "decoy-default-agent", "decoy-model-provider", "dotenv-model", "leaked-file-model", "leaked-parent-model", "mk3-other", "not-an-object", "UNRECOGNIZED_EVENT", "BogusEvent", "not_a_type", "beforeShellExecution", "WRONG_MCP_ARRAY", "vibe-map-server", "notkimi", "notdeepseek", "xglmish", "3.12.3"];
const BANNED_KEYS = new Set(["api_key", "apiKey", "token", "headers", "command", "args", "url", "auth", "systemPrompt", "env"]);
const ROW_KEYS = ["cli", "installed", "version", "configured", "hookHome", "hookProject", "talky", "models", "agents", "mcp", "profiles", "events", "provider", "processes", "joined", "running"];

function walkKeys(value: unknown, keys: string[]): void {
  if (Array.isArray(value)) for (const item of value) walkKeys(item, keys);
  else if (value && typeof value === "object") for (const [key, child] of Object.entries(value as Record<string, unknown>)) { keys.push(key); walkKeys(child, keys); }
}

function write(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

function fifo(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const made = Bun.spawnSync(["mkfifo", file]);
  if (made.exitCode !== 0) throw new Error(made.stderr.toString() || "mkfifo failed");
}

function childEnv(home: string, data: string, bin: string): Record<string, string> {
  const env: Record<string, string> = { HOME: home, TALKYAI_HOME: data, PATH: bin, VIBE_HOME: path.join(home, ".vibe") };
  for (const key of ["TMPDIR", "LANG", "TZ", "USER", "LOGNAME"]) if (process.env[key]) env[key] = process.env[key] as string;
  return env;
}

async function run(cmd: string[], env: Record<string, string>, cwd: string) {
  const proc = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const timed = await Promise.race([
    Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(([stdout, stderr, exit]) => ({ stdout, stderr, exit, hang: false })),
    Bun.sleep(20000).then(() => ({ stdout: "", stderr: "", exit: -1, hang: true })),
  ]);
  if (timed.hang) { proc.kill(); await proc.exited.catch(() => 0); }
  return timed;
}

function layout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "talky-detect-"));
  const home = path.join(root, "home"), proj = path.join(root, "proj"), data = path.join(root, "data"), bin = path.join(root, "bin");
  fs.mkdirSync(home); fs.mkdirSync(proj); fs.mkdirSync(data); fs.mkdirSync(bin);
  const bun = Bun.which("bun");
  if (!bun) throw new Error("bun missing");
  fs.symlinkSync(bun, path.join(bin, "bun"));
  return { root, home, proj, data, bin, env: childEnv(home, data, bin) };
}

function expectRowShape(row: Record<string, unknown>): void {
  expect(Object.keys(row)).toEqual(ROW_KEYS);
  expect(typeof row.cli).toBe("string");
  expect(typeof row.installed).toBe("boolean");
  expect(row.version === null || typeof row.version === "string").toBe(true);
  expect(typeof row.configured).toBe("boolean");
  expect(typeof row.hookHome).toBe("boolean");
  expect(typeof row.hookProject).toBe("boolean");
  expect(typeof row.talky).toBe("boolean");
  for (const key of ["models", "agents", "mcp", "profiles", "events"]) {
    expect(Array.isArray(row[key])).toBe(true);
    for (const item of row[key] as unknown[]) expect(typeof item).toBe("string");
  }
  expect(row.provider === null || typeof row.provider === "string" && row.provider.length > 0).toBe(true);
  for (const key of ["processes", "joined", "running"]) expect(typeof row[key]).toBe("number");
}

const talky = (event: string, id: string) => `${hook} hook ${event} --cli ${id}`;
const detect = (args: string[], env: Record<string, string>, cwd: string) => run(["bun", cli, ...args], env, cwd);

test("detect rejects unknown flags", async () => {
  const dir = layout();
  try {
    const bad = await detect(["detect", "--yaml"], dir.env, dir.proj);
    expect(bad.hang).toBe(false);
    expect(bad.exit).toBe(1);
    expect(bad.stderr).toContain("Usage: talky detect [--json]");
    const extra = await detect(["detect", "--json", "--yaml"], dir.env, dir.proj);
    expect(extra.exit).toBe(1);
    const help = await detect(["--help"], dir.env, dir.proj);
    expect(help.exit).toBe(0);
    expect(help.stdout).toContain("detect");
  } finally { fs.rmSync(dir.root, { recursive: true, force: true }); }
}, 30000);

test("detect projects allowlisted fields and never opens secret files", async () => {
  const dir = layout();
  const { home, proj, data, bin } = dir;
  const nested = path.join(proj, "nested", "deeper");
  try {
    fs.mkdirSync(path.join(proj, ".git"));
    fs.mkdirSync(nested, { recursive: true });
    write(path.join(bin, "claude"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(bin, "claude"), 0o755);
    const localBin = path.join(home, ".local", "bin");
    write(path.join(localBin, "codex"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(localBin, "codex"), 0o755);
    write(path.join(localBin, "vibe"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(localBin, "vibe"), 0o644);
    fs.mkdirSync(path.join(bin, "grok"));
    write(path.join(bin, "agy"), "not executable\n");
    fs.chmodSync(path.join(bin, "agy"), 0o644);

    write(path.join(home, ".claude/settings.json"), JSON.stringify({
      model: "claude-opus", active_model: "decoy-active-model", default_agent: "decoy-default-agent", model_provider: "decoy-model-provider",
      env: { ANTHROPIC_API_KEY: "SUPERSECRETENV" }, api_key: "SUPERSECRETKEY", systemPrompt: "SUPERSECRETPROMPT",
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: talky("SessionStart", "claude"), headers: { Authorization: "SUPERSECRETHEADERS" } }] }],
        Stop: [{ hooks: [{ type: "command", command: "SUPERSECRETCMD", args: ["SUPERSECRETARGS"], url: "SUPERSECRETURL", auth: "SUPERSECRETAUTH", token: "SUPERSECRETTOKEN" }] }],
        Empty: [{ hooks: [] }],
        UNRECOGNIZED_EVENT: [{ hooks: [{ command: talky("SessionStart", "claude") }] }],
        env: [{ hooks: [{ command: talky("SessionStart", "claude") }] }],
      },
    }));
    write(path.join(home, ".claude/agents/reviewer.md"), "# reviewer\nSUPERSECRETMD\n");
    fifo(path.join(home, ".claude/agents/blocked.md"));
    write(path.join(dir.root, "leaked-agent.md"), "SUPERSECRETMD\n");
    fs.symlinkSync(path.join(dir.root, "leaked-agent.md"), path.join(home, ".claude/agents/leaked.md"));
    fifo(path.join(home, ".claude/auth.json"));
    fifo(path.join(home, ".claude/.env"));
    fifo(path.join(home, ".claude/history.jsonl"));
    fifo(path.join(home, ".claude/projects/transcript.jsonl"));
    write(path.join(proj, ".claude/settings.local.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ command: talky("UserPromptSubmit", "claude") }] }] }, token: "SUPERSECRETTOKEN" }));
    write(path.join(proj, ".mcp.json"), JSON.stringify({
      env: { K: "SUPERSECRETENV" }, token: "SUPERSECRETTOKEN", command: "SUPERSECRETCMD",
      mcpServers: { docs: { command: "SUPERSECRETCMD", args: ["SUPERSECRETARGS"], env: { K: "SUPERSECRETENV" }, url: "SUPERSECRETURL", auth: "SUPERSECRETAUTH" }, skipped: "not-an-object" },
    }));
    fifo(path.join(proj, ".env"));

    write(path.join(home, ".codex/config.toml"), 'model = "gpt-5.1"\nmodel_provider = "openai"\n\n[profiles.legacy]\nmodel = "legacy-model-name"\napi_key = "SUPERSECRETKEY"\n\n[mcp_servers.docs]\ncommand = "SUPERSECRETCMD"\nurl = "SUPERSECRETURL"\n');
    write(path.join(home, ".codex/work.config.toml"), 'api_key = "SUPERSECRETPROFILE"\n');
    fifo(path.join(home, ".codex/alt.config.toml"));
    write(path.join(dir.root, "linked-profile.toml"), 'api_key = "SUPERSECRETPROFILE"\n');
    fs.symlinkSync(path.join(dir.root, "linked-profile.toml"), path.join(home, ".codex/linked.config.toml"));
    fifo(path.join(home, ".codex/auth.json"));
    fifo(path.join(home, ".codex/.credentials.json"));
    write(path.join(home, ".codex/hooks.json"), JSON.stringify({
      extraHooks: [{ command: "SUPERSECRETCMD" }],
      hooks: {
        SessionStart: [{ hooks: [{ command: talky("SessionStart", "codex") }] }],
        PostToolUse: [{ hooks: [{ command: "SUPERSECRETCMD" }] }],
        NotEvent: "nope",
        StringArray: ["just-a-string"],
        BogusEvent: [{ hooks: [{ command: talky("SessionStart", "codex") }] }],
        env: [{ hooks: [{ command: talky("SessionStart", "codex") }] }],
      },
    }));

    write(path.join(home, ".gemini/settings.json"), JSON.stringify({
      model: { name: "gemini-2.5-pro", api_key: "SUPERSECRETKEY" },
      active_model: "decoy-active-model", default_agent: "decoy-default-agent", model_provider: "decoy-model-provider",
      agents: { overrides: { planner: { systemPrompt: "SUPERSECRETPROMPT" } } },
      mcpServers: { search: { command: "SUPERSECRETCMD", headers: { H: "SUPERSECRETHEADERS" }, url: "SUPERSECRETURL" } },
      hooks: { BeforeAgent: [{ hooks: [{ command: "SUPERSECRETCMD" }] }] },
    }));
    write(path.join(home, ".gemini/agents/writer.md"), "SUPERSECRETMD\n");
    write(path.join(proj, ".gemini/settings.json"), "{");
    fifo(path.join(home, ".gemini/mcp_credentials.json"));
    write(path.join(data, "installed.json"), JSON.stringify(["gemini", "SUPERSECRETINSTALLED"]) + "\n");

    write(path.join(home, ".gemini/config/hooks.json"), JSON.stringify({
      talkyai: { SessionStart: [{ command: talky("SessionStart", "agy") }], PreInvocation: [{ command: "SUPERSECRETCMD" }], Stop: [{ command: talky("Stop", "agy") }] },
      env: { X: "SUPERSECRETENV" },
    }));
    write(path.join(proj, ".agents/hooks.json"), JSON.stringify({ talkyai: { SessionStart: [{ command: talky("SessionStart", "agy") }] } }));

    write(path.join(home, ".grok/config.toml"), `[models]\ndefault = "grok-3"\n\n[agent]\nname = "pilot"\n\n[mcp_servers.ctx]\ncommand = "SUPERSECRETCMD"\nurl = "SUPERSECRETURL"\n\n[[hooks.Stop]]\ncommand = "${talky("Stop", "grok")}"\n`);
    fifo(path.join(home, ".grok/auth.json"));

    write(path.join(home, ".cursor/cli-config.json"), JSON.stringify({ model: "composer-1", api_key: "SUPERSECRETKEY", auth: { token: "SUPERSECRETTOKEN" } }));
    write(path.join(home, ".cursor/mcp.json"), JSON.stringify({ mcpServers: { ide: { command: "SUPERSECRETCMD", args: ["SUPERSECRETARGS"] } } }));
    write(path.join(home, ".cursor/hooks.json"), JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: talky("sessionStart", "cursor-agent") }], postToolUse: [{ command: talky("postToolUse", "cursor-agent") }], beforeShellExecution: [{ command: "SUPERSECRETCMD" }], UNRECOGNIZED_EVENT: [{ command: talky("sessionStart", "cursor-agent") }] } }));
    write(path.join(proj, ".cursor/hooks.json"), JSON.stringify({ version: 1, hooks: { sessionEnd: [{ command: talky("sessionEnd", "cursor-agent") }] } }));
    fifo(path.join(home, ".cursor/auth.json"));
    fifo(path.join(home, ".cursor/sessions.json"));

    write(path.join(home, ".vibe/config.toml"), 'active_model = "devstral"\ndefault_agent = "coder"\n\n[[models]]\nalias = "devstral"\nname = "devstral-small"\napi_key = "SUPERSECRETKEY"\n\n[[mcp_servers]]\nname = "fetch"\nurl = "SUPERSECRETURL"\ncommand = "SUPERSECRETCMD"\n');
    write(path.join(home, ".vibe/hooks.toml"), `[[hooks]]\nname = "talkyai-session-start"\ntype = "session_start"\ncommand = "${talky("session_start", "vibe")}"\n\n[[hooks]]\nname = "other"\ntype = "post_tool"\ncommand = "SUPERSECRETCMD"\n\n[[hooks]]\nname = "talkyai-nope"\ntype = "not_a_type"\ncommand = "${talky("session_start", "vibe")}"\n`);
    write(path.join(proj, ".vibe/hooks.toml"), `[[hooks]]\nname = "talkyai-post-agent"\ntype = "post_agent"\ncommand = "SUPERSECRETCMD"\n`);
    fifo(path.join(home, ".vibe/.env"));

    const human = await detect(["detect"], dir.env, nested);
    const json = await detect(["detect", "--json"], dir.env, nested);
    expect(human.hang).toBe(false);
    expect(json.hang).toBe(false);
    expect(human.exit).toBe(0);
    expect(json.exit).toBe(0);
    for (const out of [human, json]) {
      expect(out.stdout).not.toContain(hook);
      for (const word of BANNED) {
        expect(out.stdout).not.toContain(word);
        expect(out.stderr).not.toContain(word);
      }
    }
    const report = JSON.parse(json.stdout) as { clis: Array<Record<string, unknown>>; via: unknown[] };
    const keys: string[] = [];
    walkKeys(report, keys);
    for (const key of keys) expect(BANNED_KEYS.has(key)).toBe(false);
    expect(report.clis.map((row) => row.cli)).toEqual(["claude", "codex", "gemini", "agy", "grok", "cursor-agent", "vibe"]);
    expect(report.via).toEqual([]);
    const row = (name: string) => report.clis.find((item) => item.cli === name) as Record<string, unknown>;
    for (const name of ["claude", "codex", "gemini", "agy", "grok", "cursor-agent", "vibe"]) expectRowShape(row(name));
    expect(row("claude")).toMatchObject({ installed: true, version: null, configured: true, models: ["claude-opus"], agents: ["reviewer"], mcp: ["docs"], profiles: [], provider: null, events: ["SessionStart", "Stop", "UserPromptSubmit"], talky: true, hookHome: true, hookProject: true, joined: 0 });
    expect(row("codex")).toMatchObject({ installed: true, version: null, configured: true, models: ["gpt-5.1"], agents: [], mcp: ["docs"], profiles: ["work"], provider: "openai", events: ["PostToolUse", "SessionStart"], talky: true, hookHome: true, hookProject: false, joined: 0 });
    expect(row("gemini")).toMatchObject({ installed: false, version: null, configured: true, models: ["gemini-2.5-pro"], agents: ["planner", "writer"], mcp: ["search"], profiles: [], provider: null, events: ["BeforeAgent"], talky: false, hookHome: false, hookProject: false, joined: 0 });
    expect(row("agy")).toMatchObject({ installed: false, version: null, configured: true, models: ["gemini-2.5-pro"], agents: ["planner", "writer"], mcp: ["search"], profiles: [], provider: null, events: ["PreInvocation", "SessionStart", "Stop"], talky: true, hookHome: true, hookProject: true, joined: 0 });
    expect(row("grok")).toMatchObject({ installed: false, version: null, configured: true, models: ["grok-3"], agents: ["pilot"], mcp: ["ctx"], profiles: [], provider: null, events: ["SessionStart", "Stop", "UserPromptSubmit"], talky: true, hookHome: true, hookProject: true, joined: 0 });
    const nativeCursor = process.platform === "linux";
    expect(row("cursor-agent")).toMatchObject(nativeCursor
      ? { installed: false, version: null, configured: true, models: ["composer-1"], agents: [], mcp: ["ide"], profiles: [], provider: null, events: ["postToolUse", "sessionEnd", "sessionStart"], talky: true, hookHome: true, hookProject: true, joined: 0 }
      : { installed: false, version: null, configured: true, models: ["composer-1"], agents: [], mcp: ["ide"], profiles: [], provider: null, events: ["SessionStart", "Stop", "UserPromptSubmit"], talky: true, hookHome: true, hookProject: true, joined: 0 });
    expect(row("vibe")).toMatchObject({ installed: false, version: null, configured: true, models: ["devstral", "devstral-small"], agents: ["coder"], mcp: ["fetch"], profiles: [], provider: null, events: ["post_agent", "post_tool", "session_start"], talky: true, hookHome: true, hookProject: true, joined: 0 });
    for (const name of ["claude", "codex", "gemini", "agy", "grok", "cursor-agent", "vibe"]) expect(row(name).running).toBe(row(name).processes);
    expect(human.stdout.split("\n")[0]).toBe("CLI  installed  version  configured  hooks  running");
    expect(human.stdout).toMatch(/^claude  yes  unknown  yes  home\+project  \d+$/m);
    expect(human.stdout).toMatch(/^codex  yes  unknown  yes  home  \d+$/m);
    expect(human.stdout).toMatch(/^gemini  no  unknown  yes  no  \d+$/m);
    expect(human.stdout).toMatch(/^agy  no  unknown  yes  home\+project  \d+$/m);
    expect(human.stdout).toMatch(/^grok  no  unknown  yes  home\+project  \d+$/m);
    expect(human.stdout).toMatch(/^cursor-agent  no  unknown  yes  home\+project  \d+$/m);
    expect(human.stdout).toMatch(/^vibe  no  unknown  yes  home\+project  \d+$/m);
    expect(human.stdout).toContain("  profiles: work");
    expect(human.stdout).not.toContain("alt");
    expect(human.stdout).toContain("  provider: openai");
    expect(human.stdout).toContain("  agents: pilot");
    expect(human.stdout).not.toContain("binary=");
    expect(human.stdout).not.toContain("home+installed");
  } finally { fs.rmSync(dir.root, { recursive: true, force: true }); }
}, 45000);

test("detect ignores a symlinked install record", async () => {
  const dir = layout();
  try {
    write(path.join(dir.root, "installed-target.json"), JSON.stringify(["claude", "vibe"]) + "\nSUPERSECRETINSTALLED\n");
    fs.symlinkSync(path.join(dir.root, "installed-target.json"), path.join(dir.data, "installed.json"));
    const json = await detect(["detect", "--json"], dir.env, dir.proj);
    expect(json.hang).toBe(false);
    expect(json.exit).toBe(0);
    expect(json.stdout).not.toContain("SUPERSECRETINSTALLED");
    const report = JSON.parse(json.stdout) as { clis: Array<Record<string, unknown>> };
    for (const row of report.clis) {
      expect(row.talky).toBe(false);
      expect(row.configured).toBe(false);
      expect(row.hookHome).toBe(false);
      expect(row.hookProject).toBe(false);
    }
  } finally { fs.rmSync(dir.root, { recursive: true, force: true }); }
}, 30000);

test("detect launcher ignores project dotenv", async () => {
  const dir = layout();
  try {
    fs.mkdirSync(path.join(dir.proj, ".git"));
    const decoy = path.join(dir.root, "decoy-codex");
    write(path.join(decoy, "config.toml"), 'model = "dotenv-model"\n');
    write(path.join(dir.home, ".codex/config.toml"), 'model = "kept-codex-model"\n');
    write(path.join(dir.proj, ".env"), `CODEX_HOME=${decoy}\nANTHROPIC_API_KEY=SUPERSECRETENV\n`);
    const json = await run([hook, "detect", "--json"], dir.env, dir.proj);
    expect(json.hang).toBe(false);
    expect(json.exit).toBe(0);
    expect(json.stdout).toContain("kept-codex-model");
    expect(json.stdout).not.toContain("dotenv-model");
    expect(json.stdout).not.toContain("SUPERSECRETENV");
    expect(json.stderr).not.toContain("dotenv-model");
  } finally { fs.rmSync(dir.root, { recursive: true, force: true }); }
}, 30000);

test("detect does not follow symlinked cursor config", async () => {
  const fileDir = layout();
  const parentDir = layout();
  try {
    write(path.join(fileDir.root, "outside-cli.json"), JSON.stringify({ model: "leaked-file-model", api_key: "SUPERSECRETKEY" }));
    fs.mkdirSync(path.join(fileDir.home, ".cursor"));
    fs.symlinkSync(path.join(fileDir.root, "outside-cli.json"), path.join(fileDir.home, ".cursor/cli-config.json"));
    const fileJson = await detect(["detect", "--json"], fileDir.env, fileDir.proj);
    expect(fileJson.exit).toBe(0);
    expect(fileJson.stdout).not.toContain("leaked-file-model");
    expect(fileJson.stdout).not.toContain("SUPERSECRETKEY");

    const outside = path.join(parentDir.root, "outside-cursor");
    write(path.join(outside, "cli-config.json"), JSON.stringify({ model: "leaked-parent-model", api_key: "SUPERSECRETKEY" }));
    fs.symlinkSync(outside, path.join(parentDir.home, ".cursor"));
    const parentJson = await detect(["detect", "--json"], parentDir.env, parentDir.proj);
    expect(parentJson.exit).toBe(0);
    expect(parentJson.stdout).not.toContain("leaked-parent-model");
    expect(parentJson.stdout).not.toContain("SUPERSECRETKEY");
  } finally {
    fs.rmSync(fileDir.root, { recursive: true, force: true });
    fs.rmSync(parentDir.root, { recursive: true, force: true });
  }
}, 30000);

test("detect reads version from a versioned path and keeps native cursor local", async () => {
  const dir = layout();
  try {
    const versions = path.join(dir.bin, "versions-root", "cursor-agent", "versions", "2026.11.22");
    write(path.join(versions, "cursor-agent"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(versions, "cursor-agent"), 0o755);
    fs.symlinkSync(path.join(versions, "cursor-agent"), path.join(dir.bin, "cursor-agent"));
    write(path.join(dir.home, ".claude/settings.json"), JSON.stringify({
      model: "claude-opus",
      hooks: { SessionStart: [{ hooks: [{ command: talky("SessionStart", "claude") }] }] },
    }));
    write(path.join(dir.home, ".cursor/cli-config.json"), JSON.stringify({ model: "composer-1" }));
    write(path.join(dir.home, ".cursor/hooks.json"), JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: talky("sessionStart", "cursor-agent") }] } }));
    const json = await detect(["detect", "--json"], dir.env, dir.proj);
    expect(json.hang).toBe(false);
    expect(json.exit).toBe(0);
    const report = JSON.parse(json.stdout) as { clis: Array<Record<string, unknown>> };
    const cursor = report.clis.find((row) => row.cli === "cursor-agent") as Record<string, unknown>;
    const claude = report.clis.find((row) => row.cli === "claude") as Record<string, unknown>;
    expectRowShape(cursor);
    expect(cursor).toMatchObject({ installed: true, version: "2026.11.22", configured: true, models: ["composer-1"], events: ["sessionStart"], talky: true, hookHome: true, hookProject: false });
    expect(claude).toMatchObject({ models: ["claude-opus"], events: ["SessionStart"], talky: true });
    expect(json.stdout).not.toContain("claude-opus\", \"composer-1");
  } finally { fs.rmSync(dir.root, { recursive: true, force: true }); }
}, 30000);

test("detect counts only local non-offline joined seats", async () => {
  const dir = layout();
  const sleeper = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });
  const hub = Bun.spawn(["bun", cli, "hub"], { cwd: dir.proj, env: dir.env, stdout: "ignore", stderr: "ignore" });
  const sock = path.join(dir.data, "hub.sock");
  try {
    let healthy = false;
    for (let i = 0; i < 100 && !healthy; i++) {
      if (fs.existsSync(sock)) {
        try { healthy = (await fetch("http://localhost/v0/health", { unix: sock })).ok; } catch { healthy = false; }
      }
      if (!healthy) await Bun.sleep(50);
    }
    expect(healthy).toBe(true);
    const join = async (seat: string, fields: Record<string, unknown>) => {
      const res = await fetch("http://localhost/v0/join", { method: "POST", unix: sock, headers: { "content-type": "application/json" }, body: JSON.stringify({ seat, cli: "claude", cwd: dir.proj, joinedAt: new Date().toISOString(), ...fields }) } as RequestInit);
      const text = await res.text();
      if (!res.ok) throw new Error(text);
    };
    const host = os.hostname();
    await join("glm@lab", { machine: host, pid: sleeper.pid, model: "glm-5.3" });
    await join("kimi@lab", { machine: host, pid: sleeper.pid, model: "k3-256k" });
    await join("seek@lab", { machine: host, pid: sleeper.pid, model: "deepseek-flash" });
    await join("other@lab", { machine: host, pid: sleeper.pid, model: "mk3-other" });
    await join("k2@lab", { machine: host, pid: sleeper.pid, model: "k2-0905" });
    await join("notkimi@lab", { machine: host, pid: sleeper.pid, model: "notkimi" });
    await join("notdeep@lab", { machine: host, pid: sleeper.pid, model: "notdeepseek" });
    await join("xglm@lab", { machine: host, pid: sleeper.pid, model: "xglmish" });
    await join("gone@lab", { machine: host, pid: sleeper.pid, model: "SUPERSECRETOFFLINE" });
    // Only the peer stream establishes foreign ownership. Include a same-host
    // peer and one without machine metadata so filtering must check ownerHub.
    const conn = crypto.randomUUID(), ownerHub = crypto.randomUUID();
    const stream = await fetch(`http://localhost/v0/peer/stream?conn=${conn}`, { unix: sock });
    const frame = async (type: string, fields: object) => {
      const result = await fetch(`http://localhost/v0/peer/frame?conn=${conn}`, {
        unix: sock, method: "POST", body: JSON.stringify({ v: 0, type, ...fields }),
      });
      expect(result.status).toBe(204);
    };
    await frame("hello", { protocol: 0, hubId: ownerHub, hubName: "remote", numberingEpoch: "0" });
    for (const [seat, machine, model] of [
      ["remote@lab", "remote-box", "SUPERSECRETREMOTE"],
      ["peer@lab", host, "SUPERSECRETOWNER"],
      ["ghost@lab", undefined, "SUPERSECRETGHOST"],
    ]) {
      const since = new Date().toISOString();
      await frame("row", { row: { seat, machine, model, ownerHub, cli: "claude", pid: sleeper.pid, cwd: dir.proj,
        via: "join", epoch: 1, groups: ["@lab"], state: "working", since, joinedAt: since, presenceN: 1, source: "hook", wake: "none" } });
    }
    await frame("ack", { n: 0 });
    const who = await (await fetch("http://localhost/v0/who", { unix: sock })).json() as { seats: { ownerHub: string }[] };
    expect(who.seats.filter(s => s.ownerHub === ownerHub)).toHaveLength(3);
    const ended = await fetch(`http://localhost/v0/hook?seat=gone%40lab&pid=${sleeper.pid}&cli=claude&event=SessionEnd`, { method: "POST", unix: sock } as RequestInit);
    expect(ended.ok).toBe(true);
    const json = await detect(["detect", "--json"], dir.env, dir.proj);
    const human = await detect(["detect"], dir.env, dir.proj);
    await stream.body?.cancel();
    expect(json.hang).toBe(false);
    expect(json.exit).toBe(0);
    expect(human.exit).toBe(0);
    const report = JSON.parse(json.stdout) as { clis: Array<{ cli: string; joined: number; running: number }>; via: Array<{ vendor: string; model: string; running: number }> };
    expect(report.clis.find((row) => row.cli === "claude")?.joined).toBe(8);
    expect((report.clis.find((row) => row.cli === "claude")?.running ?? 0) >= 1).toBe(true);
    expect(report.clis.filter((row) => row.cli !== "claude").every((row) => row.joined === 0)).toBe(true);
    expect(report.via).toEqual([
      { vendor: "deepseek", model: "deepseek-flash", running: 1 },
      { vendor: "glm", model: "glm-5.3", running: 1 },
      { vendor: "kimi", model: "k2-0905", running: 1 },
      { vendor: "kimi", model: "k3-256k", running: 1 },
    ]);
    for (const out of [json.stdout, human.stdout, json.stderr, human.stderr]) {
      expect(out).not.toContain("SUPERSECRETREMOTE");
      expect(out).not.toContain("SUPERSECRETOFFLINE");
      expect(out).not.toContain("SUPERSECRETOWNER");
      expect(out).not.toContain("SUPERSECRETGHOST");
      expect(out).not.toContain("mk3-other");
      expect(out).not.toContain("notkimi");
      expect(out).not.toContain("notdeepseek");
      expect(out).not.toContain("xglmish");
    }
    expect(human.stdout).toContain("deepseek via claude  model=deepseek-flash  running=1");
    expect(human.stdout).toContain("glm via claude  model=glm-5.3  running=1");
    expect(human.stdout).toContain("kimi via claude  model=k2-0905  running=1");
    expect(human.stdout).toContain("kimi via claude  model=k3-256k  running=1");
  } finally {
    try { sleeper.kill(); } catch { /* already gone */ }
    try { hub.kill(); } catch { /* already gone */ }
    try { const pid = Number(fs.readFileSync(path.join(dir.data, "hub.lock", "pid"), "utf8").trim()); if (pid > 0) process.kill(pid, "SIGTERM"); } catch { /* hub already stopped */ }
    await Promise.race([hub.exited.catch(() => 0), Bun.sleep(1500)]);
    fs.rmSync(dir.root, { recursive: true, force: true });
  }
}, 45000);

test("detect keeps ownership, mcp shape, and shared settings apart", async () => {
  const dir = layout();
  try {
    fs.mkdirSync(path.join(dir.proj, ".git"));
    write(path.join(dir.home, ".claude/settings.json"), JSON.stringify({
      model: "claude-only-model",
      hooks: { Stop: [{ hooks: [{ command: "echo hi" }] }] },
    }));
    write(path.join(dir.proj, ".mcp.json"), JSON.stringify({ mcpServers: [{ name: "WRONG_MCP_ARRAY" }] }));
    write(path.join(dir.home, ".gemini/settings.json"), JSON.stringify({
      model: "gemini-2.5-pro",
      hooks: { SessionStart: [{ hooks: [{ command: talky("SessionStart", "gemini") }] }] },
    }));
    write(path.join(dir.home, ".vibe/config.toml"), '[mcp_servers.leak]\nname = "vibe-map-server"\n');
    const json = await detect(["detect", "--json"], dir.env, dir.proj);
    const human = await detect(["detect"], dir.env, dir.proj);
    expect(json.hang).toBe(false);
    expect(json.exit).toBe(0);
    expect(human.exit).toBe(0);
    expect(json.stdout).not.toContain("WRONG_MCP_ARRAY");
    expect(json.stdout).not.toContain("vibe-map-server");
    expect(human.stdout).not.toContain("WRONG_MCP_ARRAY");
    expect(human.stdout).not.toContain("vibe-map-server");
    const report = JSON.parse(json.stdout) as { clis: Array<Record<string, unknown>> };
    const row = (name: string) => report.clis.find((item) => item.cli === name) as Record<string, unknown>;
    expect(row("claude")).toMatchObject({ models: ["claude-only-model"], events: ["Stop"], talky: false, hookHome: false, hookProject: false, mcp: [] });
    expect(row("grok")).toMatchObject({ models: [], events: ["Stop"], talky: false, hookHome: false, hookProject: false });
    expect(row("gemini")).toMatchObject({ models: ["gemini-2.5-pro"], events: ["SessionStart"], talky: true, hookHome: true, hookProject: false });
    expect(row("agy")).toMatchObject({ models: ["gemini-2.5-pro"], events: [], talky: false, hookHome: false, hookProject: false });
    expect(row("vibe").mcp).toEqual([]);
    const native = process.platform === "linux";
    expect(row("cursor-agent")).toMatchObject(native
      ? { models: [], events: [], talky: false, hookHome: false, hookProject: false }
      : { models: [], events: ["Stop"], talky: false, hookHome: false, hookProject: false });
    expect(human.stdout).toMatch(/^claude  no  unknown  yes  no  \d+$/m);
    expect(human.stdout).toMatch(/^agy  no  unknown  yes  no  \d+$/m);
    expect(human.stdout).toMatch(/^gemini  no  unknown  yes  home  \d+$/m);
    expect(String(row("grok").models)).not.toContain("claude-only-model");
    expect(String(row("cursor-agent").models)).not.toContain("claude-only-model");
  } finally { fs.rmSync(dir.root, { recursive: true, force: true }); }
}, 30000);

test("detect ignores a pyenv version path", async () => {
  const dir = layout();
  try {
    const py = path.join(dir.bin, "pyenv", "versions", "3.12.3", "bin");
    write(path.join(py, "vibe"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(py, "vibe"), 0o755);
    fs.symlinkSync(path.join(py, "vibe"), path.join(dir.bin, "vibe"));
    const claudeDir = path.join(dir.bin, "share", "claude", "versions", "2.1.340");
    write(path.join(claudeDir, "claude"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(claudeDir, "claude"), 0o755);
    fs.symlinkSync(path.join(claudeDir, "claude"), path.join(dir.bin, "claude"));
    const json = await detect(["detect", "--json"], dir.env, dir.proj);
    const human = await detect(["detect"], dir.env, dir.proj);
    expect(json.exit).toBe(0);
    expect(human.exit).toBe(0);
    const report = JSON.parse(json.stdout) as { clis: Array<Record<string, unknown>> };
    const row = (name: string) => report.clis.find((item) => item.cli === name) as Record<string, unknown>;
    expect(row("vibe")).toMatchObject({ installed: true, version: null });
    expect(row("claude")).toMatchObject({ installed: true, version: "2.1.340" });
    expect(json.stdout).not.toContain("3.12.3");
    expect(human.stdout).not.toContain("3.12.3");
    expect(human.stdout).toMatch(/^vibe  yes  unknown  no  no  \d+$/m);
    expect(human.stdout).toMatch(/^claude  yes  2\.1\.340  no  no  \d+$/m);
  } finally { fs.rmSync(dir.root, { recursive: true, force: true }); }
}, 30000);
