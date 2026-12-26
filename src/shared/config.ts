import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function attempt<T>(fn: () => T): T | undefined {
  try { return fn(); } catch { return undefined; }
}

export function getTalkyHome(): string {
  return process.env.TALKYAI_HOME || path.join(os.homedir(), ".talkyai");
}

export function getPaths(home = getTalkyHome()) {
  return { home, sock: path.join(home, "hub.sock"), db: path.join(home, "hub.db") };
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o700);
}

const escapeDisplay = (text: string) => text.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]/g, (ch) => {
  const cp = ch.codePointAt(0) ?? 0;
  return `\\u${cp.toString(16).toUpperCase().padStart(4, "0")}`;
});

export function formatMessageLine(m: {
  sentAt: string;
  from: string;
  to: string;
  messageId: string;
  text: string;
  kind?: string;
}): string {
  const prefix = m.kind === "notice" ? "[notice] " : "";
  const head = `${prefix}[${m.sentAt}] ${m.from} -> ${m.to} (${m.messageId}): `;
  const parts = escapeDisplay(m.text).split("\n");
  return head + parts.map((line, i) => (i === 0 ? line : `> ${line}`)).join("\n");
}

type HookMsg = Parameters<typeof formatMessageLine>[0];

export function formatHookPayload(event: string, msgs: HookMsg[], cli?: string, lead = ""): string {
  const agyInject =
    cli === "agy" && (event === "PreInvocation" || event === "PostInvocation" || event === "SessionStart");
  const hint = "Run talky unread.";
  const lines = agyInject ? hint : [lead, ...msgs.map((m) => formatMessageLine(m))].filter((s) => s.length > 0).join("\n");
  const vibeCtx = cli === "vibe" && (event === "pre_agent" || event === "post_tool" || event === "session_start");
  const payload =
    cli === "cursor-agent" && (event === "sessionStart" || event === "postToolUse") ? { additional_context: lines } : cli === "vibe" && event === "post_agent"
      ? { decision: "deny", reason: lines }
      : vibeCtx
        ? { hook_specific_output: { additional_context: lines } }
        : cli === "agy" && event === "Stop"
          ? { decision: "continue", reason: lines }
          : agyInject
            ? { injectSteps: [{ systemMessage: { systemMessage: lines } }] }
            : event === "AfterAgent"
              ? { decision: "deny", reason: lines }
              : event === "Stop"
                ? { decision: "block", reason: lines }
                : { hookSpecificOutput: { hookEventName: event, additionalContext: lines } };
  return JSON.stringify(payload) + "\n";
}

export const uuidv7 = () => Bun.randomUUIDv7();
export const isTimestamp = (v: unknown): v is string =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v));

const PART_RE = /^[a-z]([a-z0-9-]{0,30}[a-z0-9])?$/;
const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function validPart(p: string): boolean {
  return PART_RE.test(p) && !p.includes("--");
}

export function isValidSeat(s: string): boolean {
  const parts = s.split("@");
  return parts.length === 2 && validPart(parts[0]) && validPart(parts[1]);
}

export function isValidGroup(g: string): boolean {
  return g.startsWith("@") && validPart(g.slice(1));
}

export function isValidUuidv7(id: string): boolean {
  return UUIDV7_RE.test(id);
}
