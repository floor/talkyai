import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

describe("M2 peer CLI", () => {
  let home: string;
  let server: ReturnType<typeof Bun.serve>;
  let peerOut: ReadableStreamDefaultController<Uint8Array> | null;
  let frames: string[] = [];
  let lastBody: any;
  const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
  const json = (body: unknown, status = 200) => Response.json(body, { status });

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-peer-cli-"));
    server = Bun.serve({
      unix: path.join(home, "hub.sock"),
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/v0/health") return json({ ok: true, protocol: 0 });
        if (url.pathname === "/v0/peer/stream") {
          return new Response(new ReadableStream({
            start(controller) {
              peerOut = controller;
              controller.enqueue(new TextEncoder().encode('{"v":0,"type":"hello"}\n'));
            },
          }));
        }
        if (url.pathname === "/v0/peer/frame") {
          frames.push(await req.text());
          peerOut?.enqueue(new TextEncoder().encode('{"v":0,"type":"pong"}\n'));
          peerOut?.close();
          return new Response(null, { status: 204 });
        }
        if (url.pathname === "/v0/links" && req.method === "POST") {
          lastBody = await req.json();
          return json({ host: lastBody.host, peerId: "peer-id", peerName: "remote", connected: lastBody.host !== "stale" });
        }
        if (url.pathname === "/v0/unlink") {
          lastBody = await req.json();
          return json({ ok: true });
        }
        if (url.pathname === "/v0/links") return json({
          hubId: "local-id", hubName: "local", links: [{
            host: "remote", peerId: "peer-id", peerName: "remote", active: true, connected: true,
            since: "2026-12-11T12:00:00.000Z", lastFrameAt: new Date().toISOString(), pendingCount: 2,
          }],
        });
        if (url.pathname === "/v0/who") return json({
          seats: [{
            seat: "agent@remote", cli: "claude", machine: "remote", cwd: "/work", state: "offline",
            since: "2026-12-11T12:00:00.000Z", source: "link", wake: "none", groups: ["@remote"],
            unread: 1, lastState: "idle", linkDownSince: "2026-12-11T12:01:00.000Z",
          }],
          machines: [{ machine: "remote", answered: false, seen: [], link: { connected: false, host: "remote" } }],
        });
        if (url.pathname.startsWith("/v0/receipts/")) return json({ messageId: "m", receipts: [], waitingFor: ["remote"] });
        return json({ error: { code: "missing", message: url.pathname } }, 404);
      },
    });
  });

  afterAll(() => {
    server.stop(true);
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function cli(args: string[], input?: string) {
    const proc = Bun.spawn(["bun", cliPath, ...args], {
      stdin: input === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, TALKYAI_HOME: home },
    });
    if (input !== undefined) { proc.stdin.write(input); proc.stdin.end(); }
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    return { stdout, stderr, exit };
  }

  test("PEER-6: peer forwards stdin frames, streams stdout, and closes cleanly", async () => {
    frames = [];
    peerOut = null;
    const result = await cli(["peer"], '{"v":0,"type":"ping"}\n');
    expect(result.exit).toBe(0);
    expect(result.stderr).toBe("");
    expect(frames).toEqual(['{"v":0,"type":"ping"}']);
    expect(result.stdout).toBe('{"v":0,"type":"hello"}\n{"v":0,"type":"pong"}\n');
  });

  test("PEER-7: a complete object without LF is discarded at EOF", async () => {
    frames = [];
    peerOut = null;
    const result = await cli(["peer"], '{"v":0,"type":"ping"}');
    expect(result.exit).toBe(0);
    expect(frames).toEqual([]);
  });

  test("PEER-6: peer closes without forwarding an oversized stdin line", async () => {
    frames = [];
    peerOut = null;
    const result = await cli(["peer"], `${"x".repeat(262_145)}\n`);
    expect(result.exit).toBe(0);
    expect(result.stderr).toBe("");
    expect(frames).toEqual([]);
  });

  test("PEER-4, PEER-5, PEER-8: link, unlink, and links use the local hub", async () => {
    let result = await cli(["link", "remote", "--cmd-json", '["bun","peer.ts"]']);
    expect(result.exit).toBe(0);
    expect(result.stdout).toContain("remote  id=peer-id  name=remote");
    expect(lastBody.cmd).toEqual(["bun", "peer.ts"]);
    result = await cli(["link", "remote", "--cmd", "bun peer.ts"]);
    expect(lastBody.cmd).toEqual(["bun peer.ts"]);
    result = await cli(["link", "stale"]);
    expect(result.exit).toBe(1);
    expect(result.stderr).toContain("stale: unreachable");
    result = await cli(["unlink", "remote"]);
    expect(result.stdout).toContain("unlinked remote");
    result = await cli(["links"]);
    expect(result.stdout).toContain("Hub: local  id=local-id");
    expect(result.stdout).toContain("state=connected");
    expect(result.stdout).toContain("pending=2");
  });

  test("PEER-22, PEER-31: who and receipts display remote state", async () => {
    const who = await cli(["who", "--all"]);
    expect(who.stdout).toContain("[remote:/work]");
    expect(who.stdout).toContain("was=idle");
    expect(who.stdout).toContain("linkDownSince=2026-12-11T12:01:00.000Z");
    expect(who.stdout).toContain("link={\"connected\":false,\"host\":\"remote\"}");
    const receipts = await cli(["receipts", "m"]);
    expect(receipts.stdout).toContain("waiting for remote");
  });
});
