import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function getTalkingHome(): string {
  return process.env.TALKING_HOME || path.join(os.homedir(), ".talking");
}

export function getPaths(home = getTalkingHome()) {
  return {
    home,
    sock: path.join(home, "hub.sock"),
    db: path.join(home, "hub.db"),
    notifyLog: path.join(home, "notify.log"),
    seatsDir: path.join(home, "seats"),
    presenceDir: path.join(home, "presence"),
    unreadDir: path.join(home, "unread"),
    readyDir: path.join(home, "ready"),
    readDir: path.join(home, "read"),
  };
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function atomicWriteFile(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  ensureDir(dir);
  const tmp = path.join(
    dir,
    `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, targetPath);
}

export function formatMessageLine(m: {
  sentAt: string;
  from: string;
  to: string;
  messageId: string;
  text: string;
}): string {
  return `[${m.sentAt}] ${m.from} -> ${m.to} (${m.messageId}): ${m.text}`;
}
