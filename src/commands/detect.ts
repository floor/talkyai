import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { attempt, getPaths } from "../shared/config.ts";
import { cursorHookKind, findGitRoot, hookFile, isTalkyCmd } from "./install.ts";
import { getProcessInfo, processIds, recogniseCli } from "../shared/proc.ts";

const CLIS = ["claude", "codex", "gemini", "agy", "grok", "cursor-agent", "vibe"] as const;
type Scope = "h" | "p";
type Bag = { models: Set<string>; agents: Set<string>; mcp: Set<string>; profiles: Set<string>; events: Set<string>; provider: string | null; hookHome: boolean; hookProject: boolean; talky: boolean };
const bag = (): Bag => ({ models: new Set(), agents: new Set(), mcp: new Set(), profiles: new Set(), events: new Set(), provider: null, hookHome: false, hookProject: false, talky: false });
const home = () => os.homedir(), obj = (v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
const add = (set: Set<string>, v: unknown) => typeof v === "string" && !!v && set.add(v);
const banned = (base: string) => base === "auth.json" || base === "mcp_credentials.json" || base === ".credentials.json" || base.startsWith(".env") || /history|transcript|session/i.test(base);
const realDir = (dir: string) => attempt(() => fs.lstatSync(dir))?.isDirectory() === true;
const statKind = (st: fs.Stats | undefined): "file" | "dir" | null => !st || st.isSymbolicLink() ? null : st.isFile() ? "file" : st.isDirectory() ? "dir" : null;
const place = (file: string, root: string): "file" | "dir" | null => {
  const base = path.resolve(root), rel = path.relative(base, path.resolve(file));
  let cur = base, kind: "file" | "dir" | null = "dir";
  const ok = !!rel && !rel.startsWith("..") && !path.isAbsolute(rel) && realDir(base) && rel.split(path.sep).every((part, i, arr) => (cur = path.join(cur, part), kind = statKind(attempt(() => fs.lstatSync(cur))), !!kind && (i < arr.length - 1 ? kind === "dir" : true)));
  return ok ? kind : null;
};
const text = (file: string, root: string) => place(file, root) === "file" && !banned(path.basename(file)) ? attempt(() => fs.readFileSync(path.resolve(file), "utf8")) ?? null : null;
const json = (file: string, root: string) => ((raw: string | null) => obj(raw == null ? null : attempt(() => JSON.parse(raw))))(text(file, root));
const toml = (file: string, root: string) => ((raw: string | null) => obj(raw == null ? null : attempt(() => Bun.TOML.parse(raw))))(text(file, root));
const ev = (id: string) => ({ claude: "SessionStart,UserPromptSubmit,PostToolUse,Stop,Notification,SessionEnd", codex: "SessionStart,UserPromptSubmit,PostToolUse,Stop", gemini: "SessionStart,BeforeAgent,AfterTool,AfterAgent,SessionEnd", agy: "SessionStart,PreInvocation,Stop", native: "sessionStart,preToolUse,afterShellExecution,postToolUse,sessionEnd", vibe: "session_start,session_end,pre_agent,post_tool,post_agent" }[id] || "").split(",");
const cmdsAny = (list: unknown) => Array.isArray(list) && list.some((item) => typeof obj(item)?.command === "string");
const cmdsOwn = (list: unknown) => Array.isArray(list) && list.some((item) => isTalkyCmd(obj(item)?.command));
const take = (table: unknown, row: Bag, scope: Scope, nested: boolean, allow: string[]) => obj(table) && Object.entries(obj(table)!).forEach(([event, list]) => allow.includes(event) && Array.isArray(list) && ((ok, owned) => (ok && row.events.add(event), owned && (scope === "h" ? row.hookHome = true : row.hookProject = true)))(nested ? list.some((group) => cmdsAny(obj(group)?.hooks)) : cmdsAny(list), nested ? list.some((group) => cmdsOwn(obj(group)?.hooks)) : cmdsOwn(list)));
const stems = (dir: string, root: string, suffix: string, set: Set<string>) => (dir === root ? realDir(dir) : place(dir, root) === "dir") && (attempt(() => fs.readdirSync(dir)) || []).forEach((name) => name.endsWith(suffix) && place(path.join(dir, name), root) === "file" && set.add(name.slice(0, -suffix.length)));
const mcpMap = (v: unknown, set: Set<string>) => obj(v) && Object.entries(obj(v)!).forEach(([key, child]) => obj(child) && set.add(key));
const mcpList = (v: unknown, set: Set<string>) => Array.isArray(v) && v.forEach((item) => add(set, obj(item)?.name));
const gemini = (file: string, root: string, row: Bag, scope: Scope, hooks: boolean) => ((data) => data && (add(row.models, typeof data.model === "string" ? data.model : obj(data.model)?.name), ((overrides) => overrides && Object.keys(overrides).forEach((key) => row.agents.add(key)))(obj(obj(data.agents)?.overrides)), mcpMap(data.mcpServers, row.mcp), hooks && take(data.hooks, row, scope, true, ev("gemini"))))(json(file, root));
const vibeHooks = (file: string | null, root: string, row: Bag, scope: Scope) => ((data) => data && Array.isArray(data.hooks) && data.hooks.forEach((item) => ((rec) => rec && typeof rec.type === "string" && ev("vibe").includes(rec.type) && (typeof rec.command === "string" || typeof rec.name === "string") && (row.events.add(rec.type), (isTalkyCmd(rec.command) || (typeof rec.name === "string" && rec.name.startsWith("talkyai-"))) && (scope === "h" ? row.hookHome = true : row.hookProject = true)))(obj(item))))(file ? toml(file, root) : null);
const fill = (rows: Map<string, Bag>) => {
  const root = findGitRoot(), h = home(), native = cursorHookKind() === "native", claudeHome = hookFile("claude", "home", null), claudeProject = root ? hookFile("claude", "project", root) : null;
  const claude = rows.get("claude")!, grok = rows.get("grok")!, cursor = rows.get("cursor-agent")!, share = [claude, grok, ...(native ? [] : [cursor])];
  claudeHome && add(claude.models, json(claudeHome, h)?.model);
  claudeProject && root && add(claude.models, json(claudeProject, root)?.model);
  share.forEach((row) => (claudeHome && take(json(claudeHome, h)?.hooks, row, "h", true, ev("claude")), claudeProject && root && take(json(claudeProject, root)?.hooks, row, "p", true, ev("claude"))));
  stems(path.join(h, ".claude", "agents"), h, ".md", claude.agents); root && mcpMap(json(path.join(root, ".mcp.json"), root)?.mcpServers, claude.mcp);
  const codexDir = path.dirname(hookFile("codex", "home", null)!), codex = rows.get("codex")!, codexData = toml(path.join(codexDir, "config.toml"), codexDir);
  codexData && (add(codex.models, codexData.model), typeof codexData.model_provider === "string" && !!codexData.model_provider && (codex.provider = codexData.model_provider), mcpMap(codexData.mcp_servers, codex.mcp));
  stems(codexDir, codexDir, ".config.toml", codex.profiles);
  take(json(hookFile("codex", "home", null)!, codexDir)?.hooks, codex, "h", true, ev("codex"));
  const gem = rows.get("gemini")!, ag = rows.get("agy")!, gemHome = hookFile("gemini", "home", null)!;
  gemini(gemHome, h, gem, "h", true); gemini(gemHome, h, ag, "h", false); stems(path.join(h, ".gemini", "agents"), h, ".md", gem.agents); stems(path.join(h, ".gemini", "agents"), h, ".md", ag.agents);
  root && (gemini(hookFile("gemini", "project", root)!, root, gem, "p", true), gemini(hookFile("gemini", "project", root)!, root, ag, "p", false), take(json(hookFile("agy", "project", root)!, root)?.talkyai, ag, "p", false, ev("agy")));
  take(json(hookFile("agy", "home", null)!, h)?.talkyai, ag, "h", false, ev("agy"));
  const grokData = toml(path.join(h, ".grok", "config.toml"), h);
  grokData && (add(grok.models, obj(grokData.models)?.default), add(grok.agents, obj(grokData.agent)?.name), mcpMap(grokData.mcp_servers, grok.mcp), take(grokData.hooks, grok, "h", false, ev("claude")));
  add(cursor.models, json(path.join(h, ".cursor", "cli-config.json"), h)?.model); mcpMap(json(path.join(h, ".cursor", "mcp.json"), h)?.mcpServers, cursor.mcp);
  native && (take(json(hookFile("cursor-agent", "home", null, "native")!, h)?.hooks, cursor, "h", false, ev("native")), root && take(json(hookFile("cursor-agent", "project", root, "native")!, root)?.hooks, cursor, "p", false, ev("native")));
  const vibe = rows.get("vibe")!, vibeHome = path.dirname(hookFile("vibe", "home", null)!), vibeData = toml(path.join(vibeHome, "config.toml"), vibeHome);
  vibeData && (add(vibe.models, vibeData.active_model), add(vibe.agents, vibeData.default_agent), Array.isArray(vibeData.models) && vibeData.models.forEach((item) => (add(vibe.models, obj(item)?.alias), add(vibe.models, obj(item)?.name))), mcpList(vibeData.mcp_servers, vibe.mcp));
  vibeHooks(hookFile("vibe", "home", null), vibeHome, vibe, "h"); root && vibeHooks(hookFile("vibe", "project", root), root, vibe, "p");
  rows.forEach((row) => row.talky = row.hookHome || row.hookProject);
};
const binary = (name: string) => {
  const file = `${process.env.PATH || ""}${path.delimiter}${path.join(home(), ".local", "bin")}`.split(path.delimiter).map((dir) => dir ? path.join(dir, name) : "").find((item) => !!item && attempt(() => fs.statSync(item).isFile() && (fs.accessSync(item, fs.constants.X_OK), true)) === true) || "";
  const real = file ? attempt(() => fs.realpathSync(file)) || "" : "";
  const version = (name === "claude" ? /\/claude\/versions\/([0-9][^/]*)/ : name === "cursor-agent" ? /\/cursor-agent\/versions\/([0-9][^/]*)/ : null)?.exec(real)?.[1] ?? null;
  return { installed: !!file, version };
};
const processes = () => {
  const seen = new Map<string, Set<number>>(), ids = attempt(() => processIds()), rows = new Map<number, { ppid: number; cli: string }>(), uid = process.getuid?.();
  ids && [...ids].forEach((pid) => ((info) => ((cli) => info && cli && rows.set(info.pid, { ppid: info.ppid, cli }))(info?.exe ? recogniseCli(info.exe) : null))(getProcessInfo(Number(pid), uid)));
  rows.forEach((row, pid) => rows.get(row.ppid)?.cli === row.cli || ((set) => (set.add(pid), seen.set(row.cli, set)))(seen.get(row.cli) || new Set<number>()));
  return seen;
};
const locals = async () => {
  const sock = getPaths().sock, there = attempt(() => fs.existsSync(sock)) === true, opt = { unix: sock } as RequestInit;
  const health = there ? await fetch("http://localhost/v0/health", opt).catch(() => null) : null, who = there ? await fetch("http://localhost/v0/who", opt).catch(() => null) : null;
  const hubId = health?.ok ? String(((await health.json().catch(() => null)) as { hubId?: string } | null)?.hubId || "") : "", body = who?.ok ? await who.json().catch(() => null) as { seats?: Array<Record<string, unknown>> } | null : null, host = os.hostname();
  return (body?.seats || []).filter((seat) => ((owner, machine) => typeof seat.cli === "string" && seat.state !== "offline" && (!owner || owner === hubId) && (!machine || machine === host))(typeof seat.ownerHub === "string" ? seat.ownerHub : "", typeof seat.machine === "string" ? seat.machine : ""));
};
const VENDORS: Array<[string, RegExp]> = [["deepseek", /(^|[^a-z0-9])deepseek([^a-z0-9]|$)/i], ["glm", /(^|[^a-z0-9])glm([^a-z0-9]|$)/i], ["kimi", /(^|[^a-z0-9])(kimi|k2|k3)([^a-z0-9]|$)/i]];
const sorted = (values: Set<string>) => [...values].sort();
const hooksOf = (row: { hookHome: boolean; hookProject: boolean }) => [row.hookHome ? "home" : "", row.hookProject ? "project" : ""].filter(Boolean).join("+") || "no";
export async function runDetect(argv: string[]): Promise<number> {
  if (argv.some((arg) => arg !== "--json")) return console.error("Usage: talky detect [--json]"), 1;
  const rows = new Map(CLIS.map((cli) => [cli, bag()])); fill(rows); const seen = processes(), live = await locals();
  const clis = CLIS.map((cli) => {
    const row = rows.get(cli)!, procs = seen.get(cli) || new Set<number>(), joined = live.filter((seat) => seat.cli === cli), ids = new Set(procs), bin = binary(cli);
    let anon = 0; joined.forEach((seat) => typeof seat.pid === "number" ? ids.add(seat.pid) : anon += 1);
    const models = sorted(row.models), agents = sorted(row.agents), mcpNames = sorted(row.mcp), profiles = sorted(row.profiles), events = sorted(row.events);
    return { cli, installed: bin.installed, version: bin.version, configured: !!(models.length || agents.length || mcpNames.length || profiles.length || row.provider || events.length || row.talky), hookHome: row.hookHome, hookProject: row.hookProject, talky: row.talky, models, agents, mcp: mcpNames, profiles, events, provider: row.provider, processes: procs.size, joined: joined.length, running: ids.size + anon };
  });
  const viaMap = new Map<string, { vendor: string; model: string; running: number }>();
  live.forEach((seat) => seat.cli === "claude" && typeof seat.model === "string" && !!seat.model && ((hit) => hit && ((via) => (via.running += 1, viaMap.set(`${hit[0]}\0${seat.model}`, via)))(viaMap.get(`${hit[0]}\0${seat.model}`) || { vendor: hit[0], model: String(seat.model), running: 0 }))(VENDORS.find(([, pattern]) => pattern.test(String(seat.model)))));
  const via = [...viaMap.values()].sort((a, b) => a.vendor.localeCompare(b.vendor) || a.model.localeCompare(b.model));
  if (argv.includes("--json")) return console.log(JSON.stringify({ clis, via })), 0;
  console.log("CLI  installed  version  configured  hooks  running");
  clis.forEach((row) => (console.log(`${row.cli}  ${row.installed ? "yes" : "no"}  ${row.version ?? "unknown"}  ${row.configured ? "yes" : "no"}  ${hooksOf(row)}  ${row.running}`), row.models.length && console.log(`  models: ${row.models.join(", ")}`), row.agents.length && console.log(`  agents: ${row.agents.join(", ")}`), row.mcp.length && console.log(`  mcp: ${row.mcp.join(", ")}`), row.profiles.length && console.log(`  profiles: ${row.profiles.join(", ")}`), row.provider && console.log(`  provider: ${row.provider}`), row.events.length && console.log(`  events: ${row.events.join(", ")}`)));
  via.forEach((row) => console.log(`${row.vendor} via claude  model=${row.model}  running=${row.running}`));
  return 0;
}
