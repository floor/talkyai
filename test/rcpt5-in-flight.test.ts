import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TalkyHub } from "../src/delivery/hub.ts";
import { uuidv7 } from "../src/shared/config.ts";

describe("RCPT-5 in-flight hold between wait and hook", () => {
  let home: string;
  let sock: string;
  let hub: TalkyHub;

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-rcpt5-"));
    process.env.TALKYAI_HOME = home;
    sock = path.join(home, "hub.sock");
    hub = new TalkyHub();
    await hub.start();
  });

  afterAll(() => {
    hub.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function join(seat: string) {
    const r = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seat,
        epoch: 1,
        groups: [],
        pid: process.pid,
        machine: os.hostname(),
        cwd: process.cwd(),
        cli: "claude", cliVersion: "2.1.348",
        joinedAt: new Date().toISOString(),
        lastSeen: new Date().toISOString(),
      }),
    });
    expect(r.status).toBe(200);
    return (await r.json()) as { epoch: number };
  }

  async function send(from: string, epoch: number, to: string, text: string) {
    const messageId = uuidv7();
    const r = await fetch("http://localhost/v0/send", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId, seat: from, epoch, to, text }),
    });
    expect(r.status).toBe(200);
    return messageId;
  }

  async function unread(seat: string, epoch: number) {
    const r = await fetch(`http://localhost/v0/unread?seat=${encodeURIComponent(seat)}&epoch=${epoch}`, { unix: sock });
    expect(r.status).toBe(200);
    return (await r.json()) as { messages: Array<{ messageId: string }> };
  }

  test("wait answer holds message from hook until read receipt is posted", async () => {
    const s = await join("snd@hold");
    const r = await join("rcv1@hold");
    const waitP = fetch(`http://localhost/v0/wait?seat=rcv1%40hold&epoch=${r.epoch}&mode=listener&timeout=5`, {
      unix: sock,
    });
    await Bun.sleep(50);
    const id = await send("snd@hold", s.epoch, "rcv1@hold", "msg-for-wait");
    const waitRes = await waitP;
    expect(waitRes.status).toBe(200);
    const waitBody = (await waitRes.json()) as { messages: Array<{ messageId: string }> };
    expect(waitBody.messages.map((m) => m.messageId)).toEqual([id]);

    const hookRes = await fetch("http://localhost/v0/hook?seat=rcv1%40hold&pid=" + process.pid + "&cli=claude&event=PostToolUse", {
      method: "POST",
      unix: sock,
    });
    expect(hookRes.status).toBe(204);

    const rcptRes = await fetch("http://localhost/v0/receipt", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seat: "rcv1@hold", epoch: r.epoch, messageIds: [id], event: "read" }),
    });
    expect(rcptRes.status).toBe(200);
  });

  test("hook answer holds message from wait until hook/shown is posted", async () => {
    const s = await join("snd2@hold");
    const r = await join("rcv2@hold");
    const id1 = await send("snd2@hold", s.epoch, "rcv2@hold", "msg-for-hook");

    const hookRes = await fetch("http://localhost/v0/hook?seat=rcv2%40hold&pid=" + process.pid + "&cli=claude&event=PostToolUse", {
      method: "POST",
      unix: sock,
    });
    expect(hookRes.status).toBe(200);
    const through = Number(hookRes.headers.get("Talky-Through"));
    const hookEpoch = Number(hookRes.headers.get("Talky-Epoch"));
    expect(through).toBeGreaterThan(0);
    expect(hookEpoch).toBe(r.epoch);

    const waitP = fetch(`http://localhost/v0/wait?seat=rcv2%40hold&epoch=${r.epoch}&mode=listener&timeout=5`, {
      unix: sock,
    });
    await Bun.sleep(50);
    const id2 = await send("snd2@hold", s.epoch, "rcv2@hold", "msg-after-hook");
    const waitRes = await waitP;
    expect(waitRes.status).toBe(200);
    const waitBody = (await waitRes.json()) as { messages: Array<{ messageId: string }> };
    expect(waitBody.messages.map((m) => m.messageId)).toEqual([id2]);
    expect(waitBody.messages.some((m) => m.messageId === id1)).toBe(false);

    const shownRes = await fetch(`http://localhost/v0/hook/shown?seat=rcv2%40hold&through=${through}&epoch=${hookEpoch}`, {
      method: "POST",
      unix: sock,
    });
    expect(shownRes.status).toBe(204);
  });

  test("confirming a later hook handoff leaves an earlier unconfirmed hook message unread", async () => {
    const s = await join("snd3@hold");
    const r = await join("rcv3@hold");
    const id1 = await send("snd3@hold", s.epoch, "rcv3@hold", "first-hook");
    const hook1 = await fetch("http://localhost/v0/hook?seat=rcv3%40hold&pid=" + process.pid + "&cli=claude&event=PostToolUse", { method: "POST", unix: sock });
    expect(hook1.status).toBe(200);
    const through1 = Number(hook1.headers.get("Talky-Through"));
    expect(Number(hook1.headers.get("Talky-Epoch"))).toBe(r.epoch);

    const id2 = await send("snd3@hold", s.epoch, "rcv3@hold", "second-hook");
    const hook2 = await fetch("http://localhost/v0/hook?seat=rcv3%40hold&pid=" + process.pid + "&cli=claude&event=PostToolUse", { method: "POST", unix: sock });
    expect(hook2.status).toBe(200);
    const through2 = Number(hook2.headers.get("Talky-Through"));
    const epoch2 = Number(hook2.headers.get("Talky-Epoch"));
    const offer2 = hook2.headers.get("Talky-Offer");
    expect(through2).toBeGreaterThan(through1);
    expect(epoch2).toBe(r.epoch);
    expect((await fetch(`http://localhost/v0/hook/shown?seat=rcv3%40hold&pid=${process.pid}&through=${through2}&epoch=${epoch2}&offer=${offer2}`, { method: "POST", unix: sock })).status).toBe(204);
    expect((await unread("rcv3@hold", r.epoch)).messages.map((m) => m.messageId)).toEqual([id1]);
    expect((await fetch(`http://localhost/v0/hook/shown?seat=rcv3%40hold&through=${through2}&epoch=${epoch2}`, { method: "POST", unix: sock })).status).toBe(204);
    expect((await unread("rcv3@hold", r.epoch)).messages.map((m) => m.messageId)).toEqual([id1]);

    const holds = (hub as any).hookShownHold.get("rcv3@hold") as Array<{ throughSeq: number; at: number }>;
    holds.find((h) => h.throughSeq === through1)!.at -= 10_001;
    const retried = await fetch("http://localhost/v0/hook?seat=rcv3%40hold&pid=" + process.pid + "&cli=claude&event=PostToolUse", { method: "POST", unix: sock });
    expect(retried.status).toBe(200);
    expect(Number(retried.headers.get("Talky-Through"))).toBe(through1);
    expect(await retried.text()).toContain(id1);
    expect(id2).not.toBe(id1);
  });

  test("confirming a later hook handoff does not read an earlier wait handoff", async () => {
    const s = await join("snd4@hold");
    const r = await join("rcv4@hold");
    const id1 = await send("snd4@hold", s.epoch, "rcv4@hold", "first-wait");
    const waited = await fetch(`http://localhost/v0/wait?seat=rcv4%40hold&epoch=${r.epoch}&mode=listener&timeout=5`, { unix: sock });
    expect(waited.status).toBe(200);
    expect(((await waited.json()) as { messages: Array<{ messageId: string }> }).messages.map((m) => m.messageId)).toEqual([id1]);

    await send("snd4@hold", s.epoch, "rcv4@hold", "second-hook");
    const hook = await fetch("http://localhost/v0/hook?seat=rcv4%40hold&pid=" + process.pid + "&cli=claude&event=PostToolUse", { method: "POST", unix: sock });
    expect(hook.status).toBe(200);
    const through = Number(hook.headers.get("Talky-Through"));
    const epoch = Number(hook.headers.get("Talky-Epoch"));
    const offer = hook.headers.get("Talky-Offer");
    expect(epoch).toBe(r.epoch);
    expect((await fetch(`http://localhost/v0/hook/shown?seat=rcv4%40hold&pid=${process.pid}&through=${through}&epoch=${epoch}&offer=${offer}`, { method: "POST", unix: sock })).status).toBe(204);
    expect((await unread("rcv4@hold", r.epoch)).messages.map((m) => m.messageId)).toEqual([id1]);
  });
});
