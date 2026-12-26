import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runSend } from "../src/commands/send.ts";
import { extractAsFlag } from "../src/delivery/client.ts";
import { TalkyHub } from "../src/delivery/hub.ts";
import { uuidv7 } from "../src/shared/config.ts";

async function withHub(fn: (home: string, sock: string) => Promise<void>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-core-p1-"));
  const previous = process.env.TALKYAI_HOME;
  process.env.TALKYAI_HOME = home;
  const hub = new TalkyHub();
  try {
    await hub.start();
    await fn(home, path.join(home, "hub.sock"));
  } finally {
    hub.stop();
    if (previous === undefined) delete process.env.TALKYAI_HOME; else process.env.TALKYAI_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function request(sock: string, pathname: string, body?: unknown) {
  return fetch(`http://localhost${pathname}`, {
    method: body === undefined && !pathname.startsWith("/v0/hook") ? "GET" : "POST",
    unix: sock,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function join(sock: string, seat: string, pid = process.pid) {
  const response = await request(sock, "/v0/join", {
    seat, cli: "claude", cliVersion: "2.1.348", machine: os.hostname(), pid, cwd: process.cwd(), joinedAt: new Date().toISOString(),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { epoch: number };
}

async function send(sock: string, seat: string, epoch: number, to: string, text: string) {
  const response = await request(sock, "/v0/send", { seat, epoch, to, text, messageId: uuidv7() });
  expect(response.status).toBe(200);
  return (await response.json()) as { messageId: string; seq: number; recipients: Array<{ state: string; push: string }> };
}

describe.serial("Core delivery and presence regressions", () => {
  test("takeover retires the old waiter and rejects its late hook confirmation", async () => {
    await withHub(async (_home, sock) => {
      const firstPid = process.ppid, secondPid = process.pid;
      const sender = await join(sock, "take-s@core");
      const first = await join(sock, "take-r@core", firstPid);
      const message = await send(sock, "take-s@core", sender.epoch, "take-r@core", "survive takeover");
      const firstHook = await request(sock, `/v0/hook?seat=take-r%40core&pid=${firstPid}&cli=claude&event=PostToolUse`);
      expect(firstHook.status).toBe(200);
      const through = Number(firstHook.headers.get("Talky-Through"));
      expect(Number(firstHook.headers.get("Talky-Epoch"))).toBe(first.epoch);

      const waiting = request(sock, `/v0/wait?seat=take-r%40core&epoch=${first.epoch}&mode=listener&timeout=5`);
      await Bun.sleep(50);
      const second = await join(sock, "take-r@core", secondPid);
      expect(second.epoch).toBe(first.epoch + 1);
      expect((await waiting).status).toBe(204);
      const secondHook = await request(sock, `/v0/hook?seat=take-r%40core&pid=${secondPid}&cli=claude&event=PostToolUse`);
      expect(secondHook.status).toBe(200);
      expect(Number(secondHook.headers.get("Talky-Through"))).toBe(through);
      expect(Number(secondHook.headers.get("Talky-Epoch"))).toBe(second.epoch);
      expect((await request(sock, `/v0/hook/shown?seat=take-r%40core&through=${through}`)).status).toBe(204);
      expect((await request(sock, `/v0/hook/shown?seat=take-r%40core&pid=${firstPid}&epoch=${second.epoch}&through=${through}`)).status).toBe(204);
      expect((await request(sock, `/v0/hook/shown?seat=take-r%40core&pid=${secondPid}&epoch=${first.epoch}&through=${through}`)).status).toBe(204);
      let unread = await request(sock, `/v0/unread?seat=take-r%40core&epoch=${second.epoch}`);
      expect(((await unread.json()) as { messages: Array<{ messageId: string }> }).messages.map((m) => m.messageId)).toEqual([message.messageId]);
      const offer = secondHook.headers.get("Talky-Offer");
      expect((await request(sock, `/v0/hook/shown?seat=take-r%40core&pid=${secondPid}&epoch=${second.epoch}&through=${through}&offer=${offer}`)).status).toBe(204);
      unread = await request(sock, `/v0/unread?seat=take-r%40core&epoch=${second.epoch}`);
      expect(((await unread.json()) as { messages: Array<{ messageId: string }> }).messages).toEqual([]);
    });
  });

  test("send treats --as forms after message text as text", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-core-send-"));
    const previous = process.env.TALKYAI_HOME;
    process.env.TALKYAI_HOME = home;
    const sent: Array<{ seat: string; to: string; text: string }> = [];
    const server = Bun.serve({
      unix: path.join(home, "hub.sock"),
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v0/who") return Response.json({ seats: [{ epoch: 7 }] });
        if (url.pathname === "/v0/send") {
          const body = await req.json() as { seat: string; to: string; text: string };
          sent.push({ seat: body.seat, to: body.to, text: body.text });
          return Response.json({ messageId: "captured", recipients: [] });
        }
        return Response.json({ error: "missing" }, { status: 404 });
      },
    });
    try {
      expect(extractAsFlag(["--", "--as", "literal"])).toEqual({ asSeat: undefined, rest: ["--", "--as", "literal"] });
      expect(await runSend(["--as", "sender@core", "receiver@core", "hello", "--as", "value"])).toBe(0);
      expect(await runSend(["--as=sender2@core", "receiver@core", "hello", "--as=value"])).toBe(0);
      expect(await runSend(["--as"])).toBe(1);
      expect(sent).toEqual([
        { seat: "sender@core", to: "receiver@core", text: "hello --as value" },
        { seat: "sender2@core", to: "receiver@core", text: "hello --as=value" },
      ]);
    } finally {
      server.stop(true);
      if (previous === undefined) delete process.env.TALKYAI_HOME; else process.env.TALKYAI_HOME = previous;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("working presence older than 120 seconds is unknown for who and not in-turn for send", async () => {
    await withHub(async (home, sock) => {
      const sender = await join(sock, "old-s@core");
      const receiver = await join(sock, "old-r@core");
      expect((await request(sock, `/v0/hook?seat=old-r%40core&pid=${process.pid}&cli=claude&event=UserPromptSubmit`)).status).toBe(204);
      const db = new Database(path.join(home, "hub.db"));
      db.prepare("UPDATE seats SET since = ? WHERE seat = ?").run(new Date(Date.now() - 120_001).toISOString(), "old-r@core");
      db.close();

      const who = await request(sock, `/v0/who?seat=old-r%40core&epoch=${receiver.epoch}`);
      expect(((await who.json()) as { seats: Array<{ state: string; source: string }> }).seats[0]).toMatchObject({ state: "unknown", source: "none" });
      const delivered = await send(sock, "old-s@core", sender.epoch, "old-r@core", "expired");
      expect(delivered.recipients[0]).toMatchObject({ state: "unknown", push: "none" });
    });
  });
});
