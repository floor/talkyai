import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fail } from "../delivery/client.ts";
import { attempt, getTalkyHome } from "../shared/config.ts";

type HookEntry = { type: string; command: string; asyncRewake?: boolean; timeout?: number };
type HookGroup = { matcher?: string; hooks?: Array<{ command?: string }> };
interface HookSpec {
  settings: string[];
  project?: string[];
  entries: (cliScript: string) => Record<string, unknown[]>;
  namedKey?: string;
  note?: string;
  flat?: boolean;
}

const cmd = (command: string, extra: Partial<HookEntry> = {}): HookEntry => ({ type: "command", command, ...extra });
const group = (...hooks: HookEntry[]) => ({ hooks });
const matched = (matcher: string, ...hooks: HookEntry[]) => ({ matcher, hooks });
const hookCmd = (cliScript: string, event: string, cli: string, flag = "") =>
  `"${cliScript && path.resolve(import.meta.dir, "../../hooks/talky")}" hook ${event} --cli ${cli}${flag ? ` ${flag}` : ""} --bun "${process.execPath}"`;
type EventSpec = [event: string, matcher?: string, hold?: boolean];
function eventEntries(cliScript: string, cli: string, events: EventSpec[], extras: Record<string, HookEntry[]> = {}): Record<string, unknown[]> {
  return Object.fromEntries(events.map(([event, matcher, hold]) => {
    const hooks = [cmd(hookCmd(cliScript, event, cli, hold ? "--hold" : "")), ...(extras[event] || [])];
    return [event, [matcher === undefined ? group(...hooks) : matched(matcher, ...hooks)]];
  }));
}
const standardSpec = (settings: string[], cli: string, events: EventSpec[]): HookSpec => ({
  settings,
  entries: (cliScript) => ({ SessionStart: [group(cmd(hookCmd(cliScript, "SessionStart", cli)))], ...eventEntries(cliScript, cli, events) }),
});

const sharedClaudeSpec: HookSpec = {
  settings: [".claude", "settings.json"], project: [".claude", "settings.local.json"],
  entries: (cliScript) => ({
    SessionStart: [group(cmd(hookCmd(cliScript, "SessionStart", "auto", "--listen"), { asyncRewake: true, timeout: 3600 }))],
    ...eventEntries(
      cliScript, "auto",
      [["UserPromptSubmit"], ["PostToolUse", ""], ["Stop"], ["Notification", "permission_prompt"], ["SessionEnd"]],
      { Stop: [cmd(hookCmd(cliScript, "Stop", "auto", "--listen"), { asyncRewake: true, timeout: 3600 })] },
    ),
  }),
};

const CLI_SPECS: Record<string, HookSpec> = {
  claude: sharedClaudeSpec,
  grok: { ...sharedClaudeSpec, note: "Grok 2.0.15 reads ~/.claude/settings.json (it ignores ~/.grok/hooks.json)." },
  "cursor-agent": { ...sharedClaudeSpec, note: "Cursor Agent is Grok 2.0.15 [unified] and shares ~/.claude/settings.json." },
  agy: {
    settings: [".gemini", "config", "hooks.json"], project: [".agents", "hooks.json"], namedKey: "talkyai",
    entries: (cliScript) => ({
      SessionStart: [cmd(hookCmd(cliScript, "SessionStart", "agy"))],
      PreInvocation: [cmd(hookCmd(cliScript, "PreInvocation", "agy"))],
      Stop: [cmd(hookCmd(cliScript, "Stop", "agy", "--hold"), { timeout: 30 })],
    }),
  },
  gemini: standardSpec(
    [".gemini", "settings.json"], "gemini",
    [["BeforeAgent"], ["AfterTool", ""], ["AfterAgent", undefined, true], ["SessionEnd"]],
  ),
  codex: standardSpec(
    [".codex", "hooks.json"], "codex",
    [["UserPromptSubmit"], ["PostToolUse", ""], ["Stop", undefined, true]],
  ),
};

export const cursorKindOf = (pick: string | undefined, real: string, platform: string): "native" | "claude" =>
  pick === "native" || pick === "claude" ? pick
  : /agent-host|\/\.grok\/downloads\/(?:grok|agent-host)-/.test(real) ? "claude"
  : (/\/cursor-agent\/versions\//.test(real) || platform === "linux") ? "native"
  : "claude";
export const cursorHookKind = (): "native" | "claude" => {
  const pick = process.env.TALKY_CURSOR_HOOKS;
  if (pick === "native" || pick === "claude") return cursorKindOf(pick, "", process.platform);
  const bin = Bun.which("cursor-agent") || "";
  return cursorKindOf(undefined, bin && fs.existsSync(bin) ? fs.realpathSync(bin) : "", process.platform);
};
const nativeCursorSpec: HookSpec = {
  settings: [".cursor", "hooks.json"], flat: true,
  note: "Native Cursor Agent reads .cursor/hooks.json (version 1).",
  entries: (cliScript) => Object.fromEntries(["sessionStart", "postToolUse", "sessionEnd"].map((event) => [event, [{ command: hookCmd(cliScript, event, "cursor-agent") }]])),
};
const CURSOR_NATIVE = "cursor-agent#native";
const cursorRecorded = (set: Set<string>): "native" | "claude" | "both" | null =>
  set.has("cursor-agent") && set.has(CURSOR_NATIVE) ? "both" : set.has(CURSOR_NATIVE) ? "native" : set.has("cursor-agent") ? "claude" : null;
const statePath = () => path.join(getTalkyHome(), "installed.json");
const specPath = (spec: HookSpec) => path.join(os.homedir(), ...spec.settings);
const readJson = (file: string) => attempt(() => JSON.parse(fs.readFileSync(file, "utf8")));
const pretty = (data: unknown) => JSON.stringify(data, null, 2);
const writeFile = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
};
export function readInstalled(): string[] {
  const raw = readJson(statePath());
  return Array.isArray(raw) ? raw.filter((x) => typeof x === "string") : [];
}

const escRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const talkyInvoke = new RegExp(
  "^\\s*(?:[A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)*(?:sh\\s+)?[\"']?(?:talky|"
  + escRe(path.resolve(import.meta.dir, "../cli.ts")) + "|"
  + escRe(path.resolve(import.meta.dir, "../../hooks/talky"))
  + ")[\"']?\\s+(?:join\\s+--hook|wait\\s+--mode\\s+listener|hook\\s+[A-Za-z0-9_]+\\s+--cli\\s+[A-Za-z0-9._-]+)(?:\\s|$)",
);
const talkyLegacy = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:sh\s+)?(?:"[^"]*\/hooks\/talky-hook\.sh"|'[^']*\/hooks\/talky-hook\.sh'|[^\s"']*\/hooks\/talky-hook\.sh)(?:\s|$)/;
const tomlCommand = (line: string) => {
  const raw = /^\s*command\s*=\s*(.*?)\s*$/.exec(line)?.[1];
  if (!raw) return "";
  return raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\\\", "\\") : raw;
};
const matchesTalky = (value: string) => !!value && (talkyInvoke.test(value) || talkyLegacy.test(value));
export const isTalkyCmd = (value: unknown) => typeof value === "string" && matchesTalky(value);
const flatOwned = (entry: unknown) => isTalkyCmd(entry && typeof entry === "object" ? (entry as { command?: unknown }).command : undefined);
const isTalkyGroup = (group: HookGroup) => Array.isArray(group.hooks) && group.hooks.some((h) => isTalkyCmd(h.command));
const talkyGroups = (groups: HookGroup[]) => groups.filter(isTalkyGroup).map((entry) => ({ ...entry, hooks: entry.hooks!.filter((hook) => isTalkyCmd(hook.command)) }));
const stripTalky = (groups: HookGroup[]) => groups.map((entry) => Array.isArray(entry.hooks) ? { ...entry, hooks: entry.hooks.filter((hook) => !isTalkyCmd(hook.command)) } : entry)
  .filter((entry) => !Array.isArray(entry.hooks) || entry.hooks.length);
type TomlPart = { text: string; talky: boolean };
const vibePath = () => path.join(process.env.VIBE_HOME || path.join(os.homedir(), ".vibe"), "hooks.toml"),
  tomlQuote = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
  badSettings = (file: string) => (console.error(`Refusing to modify unparseable settings file: ${file}`), 1);
export const installedHookFile = (cli: string): string | null => hookFile(cli, "home", null, cli === "cursor-agent" ? "claude" : undefined);
function vibeToml(cliScript: string): string {
  const rows: Array<[string, string, string, number?]> = [
    ["talkyai-session-start", "session_start", hookCmd(cliScript, "session_start", "vibe")],
    ["talkyai-pre-agent", "pre_agent", hookCmd(cliScript, "pre_agent", "vibe")],
    ["talkyai-post-tool", "post_tool", hookCmd(cliScript, "post_tool", "vibe")],
    ["talkyai-post-agent", "post_agent", hookCmd(cliScript, "post_agent", "vibe", "--hold"), 35],
    ["talkyai-session-end", "session_end", hookCmd(cliScript, "session_end", "vibe")],
  ];
  return rows.map(([name, event, command, timeout]) =>
    ["[[hooks]]", `name = ${tomlQuote(name)}`, `type = ${tomlQuote(event)}`, `command = ${tomlQuote(command)}`, timeout ? `timeout = ${timeout}` : ""].filter(Boolean).join("\n"),
  ).join("\n\n") + "\n";
}
function tomlParts(raw: string): TomlPart[] | null {
  if (!attempt(() => Bun.TOML.parse(raw))) return null;
  const starts = [...raw.matchAll(/^[ \t]*\[\[?[^\r\n#]+\]\]?[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/gm)].map((m) => m.index!).filter(Boolean);
  const cuts = [0, ...starts, raw.length];
  return cuts.slice(0, -1).map((start, i) => {
    const text = raw.slice(start, cuts[i + 1]);
    return { text, talky: /^\s*\[\[\s*hooks\s*\]\]/.test(text) && (/^[ \t]*name[ \t]*=[ \t]*"talkyai-[^"\r\n]*"/m.test(text) || text.split("\n").some((line) => matchesTalky(tomlCommand(line)))) };
  });
}
type Scope = "project" | "home";
export function findGitRoot(dir = process.cwd()): string | null {
  if (fs.existsSync(path.join(dir, ".git"))) return dir;
  return dir === path.dirname(dir) ? null : findGitRoot(path.dirname(dir));
}
export function hookFile(cli: string, scope: Scope, root: string | null, kind?: "native" | "claude"): string | null {
  if (cli === "codex") return scope === "home" ? path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "hooks.json") : null;
  const spec = cli === "cursor-agent" && kind === "native" ? nativeCursorSpec : CLI_SPECS[cli];
  if (scope === "home") return cli === "vibe" ? vibePath() : spec ? specPath(spec) : null;
  const rel = cli === "vibe" ? [".vibe", "hooks.toml"] : spec?.project ?? spec?.settings;
  return root && rel ? path.join(root, ...rel) : null;
}
function scopeNote(cli: string, scope: Scope, spec?: HookSpec, kind?: "native" | "claude"): string | undefined {
  if (scope === "project" && (cli === "grok" || (cli === "cursor-agent" && kind !== "native"))) return "Grok 2.0.15 requires folder trust for project hooks.";
  if (scope === "project" && cli === "vibe") return "Run vibe --trust or trust the folder for project hooks.";
  return spec?.note;
}

// Build an edit in memory. Preview and conflict messages may contain only
// the owned entries, never the surrounding settings.
type Edit = { label: string; before: string; after: string; conflict: boolean; next?: string };
const cliScript = path.resolve(import.meta.dir, "../cli.ts");
function planVibe(file: string, remove: boolean): Edit | null {
  const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "", parts = tomlParts(raw);
  if (!parts) return null;
  const before = parts.filter((p) => p.talky).map((p) => p.text.trim()).join("\n\n");
  const block = remove ? "" : vibeToml(cliScript), first = parts.findIndex((p) => p.talky);
  const next = first < 0 ? raw + (raw && !raw.endsWith("\n") ? "\n" : "") + block
    : parts.map((p, i) => !p.talky ? p.text : i === first ? block : "").join("");
  return { label: "talky blocks only", before: before || "(none)", after: block.trim(), conflict: !!before, next: before === block.trim() ? undefined : next };
}

function planJson(file: string, spec: HookSpec, remove: boolean): Edit | string | null {
  const data = fs.existsSync(file) ? readJson(file) : {};
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const key = spec.namedKey, desired = remove ? {} : spec.entries(cliScript);
  let before: Record<string, unknown> = {}, conflict = false, changed = false;
  if (key) {
    before = data[key] ?? {};
    conflict = data[key] !== undefined;
    changed = remove ? conflict : JSON.stringify(data[key]) !== JSON.stringify(desired);
    if (remove) delete data[key];
    else data[key] = desired;
  } else {
    const hooks = data.hooks ?? {};
    if (typeof hooks !== "object" || Array.isArray(hooks)) return null;
    if (!remove) for (const event of Object.keys(desired)) {
      const raw = hooks[event];
      if (raw !== undefined && !Array.isArray(raw)) return `Refusing to modify ${file}: ${event} is not a hook array.`;
    }
    for (const event of Object.keys(remove ? hooks : desired)) {
      const raw = hooks[event];
      if (raw !== undefined && !Array.isArray(raw)) continue;
      const current = Array.isArray(raw) ? raw as unknown[] : [];
      const old = spec.flat ? current.filter(flatOwned) : talkyGroups(current as HookGroup[]);
      if (old.length) before[event] = old;
      if (remove ? !old.length : JSON.stringify(old) === JSON.stringify(desired[event])) continue;
      conflict ||= !!old.length;
      changed = true;
      const next = spec.flat
        ? [...current.filter((entry) => !flatOwned(entry)), ...(desired[event] ?? [])]
        : [...stripTalky(current as HookGroup[]), ...(desired[event] ?? [])];
      if (next.length) hooks[event] = next;
      else delete hooks[event];
    }
    if (Object.keys(hooks).length) data.hooks = hooks;
    else delete data.hooks;
    if (!remove && spec.flat && changed && !Object.hasOwn(data, "version")) data.version = 1;
  }
  return { label: key ? key + " block only" : "talky entries only", before: pretty(before), after: pretty(desired),
    conflict, next: changed ? pretty(data) + "\n" : undefined };
}

const hookProbe = (file: string) => {
  if (!fs.existsSync(file)) return "missing";
  const data = readJson(file) as { hooks?: unknown } | undefined;
  const hooks = data && typeof data === "object" && !Array.isArray(data) ? data.hooks : "bad";
  if (hooks === "bad" || (hooks !== undefined && (typeof hooks !== "object" || !hooks || Array.isArray(hooks)))) return "bad";
  const owned = !!hooks && Object.values(hooks as Record<string, unknown>).some((raw) => Array.isArray(raw) && (raw.some(flatOwned) || talkyGroups(raw as HookGroup[]).length > 0));
  return owned ? "owned" : "clear";
};
function manage(argv: string[], remove: boolean) {
  const args = argv.filter((arg) => arg !== "--dry-run" && arg !== "--replace");
  const root = findGitRoot();
  let cli = "", scope: Scope = root ? "project" : "home";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--scope" || arg.startsWith("--scope=")) {
      const value = arg === "--scope" ? args[++i] : arg.slice(8);
      if (value !== "project" && value !== "home") return fail("Invalid --scope value. Use project or home.");
      scope = value;
    } else if (!cli && !arg.startsWith("-")) cli = arg;
  }
  if (scope === "project" && !root) return fail("No git repository found for the working directory; re-run with --scope home");
  if (cli === "codex" && scope === "project") return fail("codex: home only (Codex 0.177.3 has no project hook file; re-run with --scope home)");
  if (cli !== "vibe" && !Object.hasOwn(CLI_SPECS, cli)) return fail(`Unsupported or unmeasured CLI: ${cli || "(none)"}. Measured install targets: ${[...Object.keys(CLI_SPECS), "vibe"].join(", ")}`);
  const installed = scope === "home" ? new Set(readInstalled()) : null;
  const recorded = cli === "cursor-agent" && installed ? cursorRecorded(installed) : null;
  const live = cli === "cursor-agent" ? cursorHookKind() : undefined;
  if (recorded === "both" || (!remove && recorded && recorded !== live)) return fail("cursor-agent is already installed for a different hook file; uninstall it before switching.");
  let kind = cli !== "cursor-agent" ? undefined : remove && (recorded === "native" || recorded === "claude") ? recorded : live;
  if (cli === "cursor-agent" && remove && scope === "project" && root) {
    const nativeFile = hookFile(cli, "project", root, "native")!;
    const claudeFile = hookFile(cli, "project", root, "claude")!;
    const pick = process.env.TALKY_CURSOR_HOOKS;
    const override = pick === "native" || pick === "claude" ? pick : undefined;
    if (override) kind = override;
    else {
      const nativeState = hookProbe(nativeFile);
      const claudeState = hookProbe(claudeFile);
      if (nativeState === "bad" || claudeState === "bad") return badSettings(nativeState === "bad" ? nativeFile : claudeFile);
      if (nativeState === "owned" && claudeState === "owned") return fail("cursor-agent project hooks match both .cursor/hooks.json and .claude/settings.local.json. Set TALKY_CURSOR_HOOKS=native or TALKY_CURSOR_HOOKS=claude and re-run. Neither file was changed.");
      if (nativeState === "owned") kind = "native";
      else if (claudeState === "owned" && live === "native") return fail("cursor-agent project hooks are only in .claude/settings.local.json while Cursor resolves to native. Set TALKY_CURSOR_HOOKS=claude and re-run. Neither file was changed.");
      else if (claudeState === "owned") kind = "claude";
    }
  }
  const spec = kind === "native" ? nativeCursorSpec : CLI_SPECS[cli];
  const file = hookFile(cli, scope, root, kind)!;
  const note = scopeNote(cli, scope, spec, kind);
  if (note && !remove) console.log(`Note: ${note}`);
  const id = kind === "native" ? CURSOR_NATIVE : cli;
  if (remove) installed?.delete(id);
  else installed?.add(id);
  const shared = remove && !!installed && [...installed].some((other) => Object.hasOwn(CLI_SPECS, other) && installedHookFile(other) === file);
  if (!shared) {
    const edit = cli === "vibe" ? planVibe(file, remove) : planJson(file, spec, remove);
    if (typeof edit === "string") return fail(edit);
    if (!edit) return badSettings(file);
    const { label, before, after, conflict, next } = edit;
    if (argv.includes("--dry-run")) return console.log(`Dry run for ${cli} (${file}):\nBefore (${label}):\n${before}\nAfter (${label}):\n${after}`), 0;
    if (!remove && next !== undefined && conflict && !argv.includes("--replace"))
      return fail(`Existing talky hooks differ:\n  existing: ${before}\n  desired: ${after}\nRe-run with --replace to overwrite.`);
    if (next !== undefined) writeFile(file, next);
    console.log(remove ? `${cli}: removed talky hooks from ${file}` : next === undefined ? `${cli}: already installed in ${file} (no changes)` : `Writing talky hooks for ${cli} to ${file}:\n${after}`);
  } else console.log(`${cli}: shared ${file} kept for ${[...installed].join(", ")}`);
  if (installed && !argv.includes("--dry-run")) writeFile(statePath(), pretty([...installed]) + "\n");
  return 0;
}

export const runInstall = async (argv: string[]) => manage(argv, false);
export const runUninstall = async (argv: string[]) => manage(argv, true);
