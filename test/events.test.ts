import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TalkyHub } from "../src/delivery/hub.ts";
import { uuidv7 } from "../src/shared/config.ts";

async function openEvents(sock: string, qs = "") {
  const abort = new AbortController();
  const res = await fetch(`http://localhost/v0/events${qs}`, { unix: sock, signal: abort.signal } as RequestInit);
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const next = async (timeoutMs = 3000): Promise<Record<string, any>> => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) return JSON.parse(line);
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("timed out waiting for event");
      const got = await Promise.race([
        reader.read(),
        Bun.sleep(left).then(() => ({ done: true, value: undefined })),
      ]);
      if (got.done || !got.value) throw new Error("stream closed before event");
      buf += dec.decode(got.value, { stream: true });
    }
  };
  return { next, close: () => { abort.abort(); void reader.cancel().catch(() => {}); } };
}

describe("HTTP-26: GET /v0/events local observer stream", () => {
  test("HTTP-26: emits ready, message (without in-flight hold), and read events, with zero idle timers", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-ev-"));
    const prev = process.env.TALKYAI_HOME;
    process.env.TALKYAI_HOME = home;
    const sock = path.join(home, "hub.sock");
    const hub = new TalkyHub();
    await hub.start();
    try {
      const post = (p: string, b: unknown) => fetch(`http://localhost${p}`, { method: "POST", unix: sock, headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) } as RequestInit);
      const a = (await (await post("/v0/join", { seat: "alice@ev", cli: "claude", pid: process.pid, cwd: "/tmp" })).json()) as { epoch: number };
      const b = (await (await post("/v0/join", { seat: "bob@ev", cli: "vibe", cliVersion: "3.1.4", pid: process.pid, cwd: "/tmp" })).json()) as { epoch: number };

      const all = await openEvents(sock);
      const onlyBob = await openEvents(sock, "?seat=bob%40ev");
      try {
        const r1 = await all.next();
        const r2 = await onlyBob.next();
        expect(r1.type).toBe("ready");
        expect(r2.type).toBe("ready");

        // Send to idle non-Claude seat (wake=none) -> push="none"
        const m1 = uuidv7();
        const s1 = await post("/v0/send", { seat: "alice@ev", epoch: a.epoch, messageId: m1, from: "alice@ev", to: "bob@ev", text: "wake bob" });
        expect(s1.status).toBe(200);

        const evAll = await all.next();
        const evBob = await onlyBob.next();
        expect(evAll).toMatchObject({ type: "message", seat: "bob@ev", messageId: m1, from: "alice@ev", to: "bob@ev", kind: "message", wake: "none", push: "none", unread: 1 });
        expect(evBob.messageId).toBe(m1);

        // Crucial non-Claude wake guarantee: /v0/events marks nothing notified/read and creates NO hookShownHold
        const rcpt = (await (await fetch(`http://localhost/v0/receipts/${m1}`, { unix: sock } as RequestInit)).json()) as { receipts: Array<{ notifiedAt?: string; readAt?: string }> };
        expect(rcpt.receipts[0].notifiedAt ?? null).toBeNull();
        expect(rcpt.receipts[0].readAt ?? null).toBeNull();
        const hookRes = await fetch(`http://localhost/v0/hook?seat=bob%40ev&pid=${process.pid}&cli=vibe&event=pre_agent`, { method: "POST", unix: sock } as RequestInit);
        expect(hookRes.status).toBe(200);
        const through = hookRes.headers.get("talky-through");
        const epoch = hookRes.headers.get("talky-epoch");
        const offer = hookRes.headers.get("talky-offer");
        expect(await hookRes.text()).toContain("wake bob");

        // Confirming shown emits read event with unread=0
        await fetch(`http://localhost/v0/hook/shown?seat=bob%40ev&pid=${process.pid}&cli=vibe&through=${through}&epoch=${epoch}&offer=${offer}`, { method: "POST", unix: sock } as RequestInit);
        const evRead = await onlyBob.next();
        expect(evRead).toMatchObject({ type: "read", seat: "bob@ev", unread: 0 });
        expect((await all.next()).type).toBe("read");

        // Open waiter on bob -> next send emits push="notified"
        const waitP = fetch(`http://localhost/v0/wait?seat=bob%40ev&epoch=${b.epoch}&mode=hold&timeout=5`, { unix: sock } as RequestInit);
        await Bun.sleep(40);
        const m2 = uuidv7();
        await post("/v0/send", { seat: "alice@ev", epoch: a.epoch, messageId: m2, from: "alice@ev", to: "bob@ev", text: "held bob" });
        const evWait = await onlyBob.next();
        expect(evWait).toMatchObject({ type: "message", seat: "bob@ev", messageId: m2, push: "notified" });
        expect((await waitP).status).toBe(200);
        await post("/v0/receipt", { seat: "bob@ev", epoch: b.epoch, messageIds: [m2], event: "read" });
        expect((await onlyBob.next())).toMatchObject({ type: "read", seat: "bob@ev", unread: 0 });
      } finally {
        all.close();
        onlyBob.close();
      }
      expect((hub as unknown as { peers: { timerCount(): number } }).peers.timerCount()).toBe(0);
    } finally {
      hub.stop();
      if (prev === undefined) delete process.env.TALKYAI_HOME; else process.env.TALKYAI_HOME = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("HTTP-26: peer-delivered message emits on receiving hub /v0/events", async () => {
    const cliPath = path.resolve(import.meta.dir, "../src/cli.ts");
    const homeA = fs.mkdtempSync(path.join(os.tmpdir(), "talky-eva-"));
    const homeB = fs.mkdtempSync(path.join(os.tmpdir(), "talky-evb-"));
    const sockA = path.join(homeA, "hub.sock"), sockB = path.join(homeB, "hub.sock");
    const hubA = Bun.spawn(["bun", cliPath, "hub"], { stdout: "ignore", stderr: "ignore", env: { ...process.env, TALKYAI_HOME: homeA, TALKY_ALLOW_LINK_CMD: "1", TALKY_HUB_NAME: "hub-a" } });
    const hubB = Bun.spawn(["bun", cliPath, "hub"], { stdout: "ignore", stderr: "ignore", env: { ...process.env, TALKYAI_HOME: homeB, TALKY_HUB_NAME: "hub-b" } });
    const waitHealth = async (s: string) => {
      for (let i = 0; i < 100; i++) { try { if ((await fetch("http://localhost/v0/health", { unix: s } as RequestInit)).ok) return; } catch {} await Bun.sleep(20); }
      throw new Error(`hub failed: ${s}`);
    };
    try {
      await Promise.all([waitHealth(sockA), waitHealth(sockB)]);
      const post = (s: string, p: string, b: unknown) => fetch(`http://localhost${p}`, { method: "POST", unix: s, headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) } as RequestInit);
      const a = (await (await post(sockA, "/v0/join", { seat: "mac@evp", cli: "claude", pid: process.pid, cwd: "/tmp" })).json()) as { epoch: number };
      await post(sockB, "/v0/join", { seat: "srv@evp", cli: "vibe", cliVersion: "3.1.4", pid: process.pid, cwd: "/tmp" });
      const link = await post(sockA, "/v0/links", { host: "peer-b", cmd: ["env", `TALKYAI_HOME=${homeB}`, "bun", cliPath, "peer"] });
      expect(((await link.json()) as { connected: boolean }).connected).toBe(true);
      await Bun.sleep(100);

      const subB = await openEvents(sockB, "?seat=srv%40evp");
      try {
        expect((await subB.next()).type).toBe("ready");
        const mid = uuidv7();
        const send = await post(sockA, "/v0/send", { seat: "mac@evp", epoch: a.epoch, messageId: mid, from: "mac@evp", to: "srv@evp", text: "cross-hub-wake" });
        expect(send.status).toBe(200);
        const ev = await subB.next();
        expect(ev).toMatchObject({ type: "message", seat: "srv@evp", messageId: mid, from: "mac@evp", push: "none", unread: 1 });
      } finally {
        subB.close();
      }
    } finally {
      hubA.kill(); hubB.kill();
      await Promise.all([hubA.exited, hubB.exited]);
      fs.rmSync(homeA, { recursive: true, force: true });
      fs.rmSync(homeB, { recursive: true, force: true });
    }
  }, 15_000);
});
