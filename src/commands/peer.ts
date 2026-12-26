import * as fs from "node:fs";
import * as path from "node:path";
import { once } from "node:events";
import { peerLines } from "../delivery/frames.ts";
import { hubFetch } from "../delivery/client.ts";
import { ensureDir, getPaths } from "../shared/config.ts";

export async function ensureHubRunning(): Promise<void> {
  try { await hubFetch("/v0/health"); return; } catch {}
  const cmd = [process.execPath, path.resolve(import.meta.dir, "../cli.ts"), "hub"];
  Bun.spawn(cmd, { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
  const { home: dir, sock } = getPaths();
  ensureDir(dir);
  let watcher: fs.FSWatcher | undefined, timer: ReturnType<typeof setTimeout> | undefined, retry: ReturnType<typeof setTimeout> | undefined, settled = false;
  const done = new Promise<void>((resolve, reject) => {
    const probe = () => hubFetch("/v0/health").then(() => (settled = true, resolve()), () => !settled && !retry && (retry = setTimeout(() => (retry = undefined, probe()), fs.existsSync(sock) ? 5 : 20)));
    timer = setTimeout(() => hubFetch("/v0/health").then(() => (settled = true, resolve()), () => reject(new Error("local hub did not start"))), 1500);
    watcher = fs.watch(dir, { persistent: false }, (_e, name) => (!name || name === "hub.sock") && probe());
    watcher.on("error", () => {});
    probe();
  });
  try { await done; } finally { clearTimeout(timer); clearTimeout(retry); watcher?.close(); }
}

export async function runPeer(): Promise<number> {
  await ensureHubRunning();
  const { sock } = getPaths();
  const conn = crypto.randomUUID();
  const stop = new AbortController();
  const request = (path: string, init: RequestInit = {}) =>
    fetch(`http://localhost${path}?conn=${conn}`, { ...init, unix: sock, signal: stop.signal } as RequestInit);
  const settle = (task: Promise<void>) => task.catch((error) => {
    if (!stop.signal.aborted) throw error;
  }).finally(() => stop.abort());
  const stream = await request("/v0/peer/stream");
  if (!stream.ok) throw new Error(`peer stream: ${stream.status} ${await stream.text()}`);
  const input = settle((async () => {
    for await (const body of peerLines(process.stdin)) {
      const res = await request("/v0/peer/frame", { method: "POST", headers: { "Content-Type": "text/plain" }, body });
      if (!res.ok) throw new Error(`peer frame: ${res.status} ${await res.text()}`);
    }
  })());
  const output = settle((async () => {
    for await (const line of peerLines(stream.body!)) {
      if (!line) continue;
      const chunk = line + "\n";
      if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
    }
  })());
  await Promise.race([input, output]);
  return 0;
}
