import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TalkyHub } from "../../src/delivery/hub.ts";
import { uuidv7 } from "../../src/shared/config.ts";

describe("M2 Step 3: HTTP-3, HTTP-23, HTTP-24 hook lookup by seat, else session, else pid", () => {
  let home: string;
  let sock: string;
  let hub: TalkyHub;

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-m2-s3-"));
    process.env.TALKYAI_HOME = home;
    sock = path.join(home, "hub.sock");
    hub = new TalkyHub();
    await hub.start();
  });

  afterAll(() => {
    hub.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  test("HTTP-3, HTTP-23, HTTP-24: /v0/hook and /v0/hook/shown resolve by seat, else session, else pid", async () => {
    const machine = os.hostname();
    const join = async (body: Record<string, unknown>) => {
      const r = await fetch("http://localhost/v0/join", {
        method: "POST",
        unix: sock,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machine,
          cwd: process.cwd(),
          joinedAt: new Date().toISOString(),
          ...body,
        }),
      });
      return (await r.json()) as { epoch: number };
    };

    const jSender = await join({ seat: "sender@m2", cli: "claude", pid: process.pid });
    await join({ seat: "bysess@m2", cli: "claude", cliVersion: "2.1.348", pid: process.pid, session: "sess-hook-1" });
    await join({ seat: "bypid@m2", cli: "grok", pid: process.ppid });

    // Send one message to bysess@m2 and one to bypid@m2 (claude cli so hook shows it)
    const send = async (to: string, text: string) => {
      await fetch("http://localhost/v0/send", {
        method: "POST",
        unix: sock,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seat: "sender@m2",
          epoch: jSender.epoch,
          messageId: uuidv7(),
          from: "sender@m2",
          to,
          kind: "message",
          text,
        }),
      });
    };
    await send("bysess@m2", "hello session");

    // A session id alone does not resolve a hook.
    const hAlone = await fetch("http://localhost/v0/hook?session=sess-hook-1&cli=claude&event=PostToolUse", {
      method: "POST",
      unix: sock,
    });
    expect(hAlone.status).toBe(204);

    // The same session resolves when the current pid matches.
    const hSess = await fetch(`http://localhost/v0/hook?pid=${process.pid}&session=sess-hook-1&cli=claude&event=PostToolUse`, {
      method: "POST",
      unix: sock,
    });
    expect(hSess.status).toBe(200);
    const through = hSess.headers.get("Talky-Through");
    const epoch = hSess.headers.get("Talky-Epoch");
    const offer = hSess.headers.get("Talky-Offer");
    expect(Number(through)).toBeGreaterThan(0);
    expect(Number(epoch)).toBeGreaterThan(0);
    expect(offer).toBeTruthy();
    expect(await hSess.text()).toContain("hello session");

    const shownBare = await fetch(
      `http://localhost/v0/hook/shown?pid=${process.pid}&session=sess-hook-1&cli=claude&through=${through}&epoch=${epoch}`,
      { method: "POST", unix: sock },
    );
    expect(shownBare.status).toBe(204);
    const stillUnread = await (await fetch("http://localhost/v0/who?seat=bysess%40m2", { unix: sock })).json() as { seats: Array<{ unread: number }> };
    expect(stillUnread.seats[0]?.unread).toBe(1);

    const shownSess = await fetch(
      `http://localhost/v0/hook/shown?pid=${process.pid}&session=sess-hook-1&cli=claude&through=${through}&epoch=${epoch}&offer=${offer}`,
      { method: "POST", unix: sock },
    );
    expect(shownSess.status).toBe(204);

    const unreadAfter = await fetch("http://localhost/v0/who?seat=bysess%40m2", { unix: sock });
    const whoSess = (await unreadAfter.json()) as {
      seats: Array<{ state: string; hooksSeen: string[]; unread: number }>;
    };
    expect(whoSess.seats[0]?.state).toBe("working");
    expect(whoSess.seats[0]?.hooksSeen).toContain("PostToolUse");
    expect(whoSess.seats[0]?.unread).toBe(0);

    // 3. Lookup by pid on /v0/hook and /v0/hook/shown
    const hPid = await fetch(`http://localhost/v0/hook?pid=${process.ppid}&cli=grok&event=Stop`, {
      method: "POST",
      unix: sock,
    });
    expect(hPid.status).toBe(204);
    const whoPid = await fetch("http://localhost/v0/who?seat=bypid%40m2", { unix: sock });
    const whoPidBody = (await whoPid.json()) as {
      seats: Array<{ state: string; hooksSeen: string[] }>;
    };
    expect(whoPidBody.seats[0]?.state).toBe("idle");
    expect(whoPidBody.seats[0]?.hooksSeen).toContain("Stop");

    // 4. Wrong cli or unknown session -> 204 and no change
    const hMiss = await fetch(`http://localhost/v0/hook?pid=${process.pid}&session=sess-hook-1&cli=grok&event=Stop`, {
      method: "POST",
      unix: sock,
    });
    expect(hMiss.status).toBe(204);
    const whoSess2 = await (await fetch("http://localhost/v0/who?seat=bysess%40m2", { unix: sock })).json() as {
      seats: Array<{ state: string }>;
    };
    expect(whoSess2.seats[0]?.state).toBe("working");
  });

  test("a child hook pid resolves to the joined parent and shown marks that text read", async () => {
    const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    const senderProc = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      const machine = os.hostname();
      const join = async (body: Record<string, unknown>) => {
        const r = await fetch("http://localhost/v0/join", {
          method: "POST", unix: sock, headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ machine, cwd: process.cwd(), joinedAt: new Date().toISOString(), ...body }),
        });
        return (await r.json()) as { epoch: number };
      };
      const sender = await join({ seat: "frompar@m2", cli: "claude", pid: senderProc.pid });
      await join({ seat: "paren@m2", cli: "agy", cliVersion: "1.5.32", pid: process.pid });
      const sent = await fetch("http://localhost/v0/send", {
        method: "POST", unix: sock, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seat: "frompar@m2", epoch: sender.epoch, messageId: uuidv7(), from: "frompar@m2", to: "paren@m2", kind: "message", text: "parent-ping" }),
      });
      expect(sent.status).toBe(200);
      const hook = await fetch(`http://localhost/v0/hook?pid=${child.pid}&cli=agy&event=Stop`, { method: "POST", unix: sock });
      expect(hook.status).toBe(200);
      const through = hook.headers.get("Talky-Through");
      const epoch = hook.headers.get("Talky-Epoch");
      const offer = hook.headers.get("Talky-Offer");
      expect(Number(through)).toBeGreaterThan(0);
      expect(Number(epoch)).toBeGreaterThan(0);
      expect(offer).toBeTruthy();
      expect(await hook.text()).toContain("parent-ping");
      const who = (await (await fetch("http://localhost/v0/who?seat=paren%40m2", { unix: sock })).json()) as { seats: Array<{ hooksSeen: string[]; unread: number }> };
      expect(who.seats[0]?.hooksSeen).toContain("Stop");
      expect(who.seats[0]?.unread).toBe(1);
      const shown = await fetch(`http://localhost/v0/hook/shown?pid=${child.pid}&cli=agy&through=${through}&epoch=${epoch}&offer=${offer}`, { method: "POST", unix: sock });
      expect(shown.status).toBe(204);
      const after = (await (await fetch("http://localhost/v0/who?seat=paren%40m2", { unix: sock })).json()) as { seats: Array<{ unread: number }> };
      expect(after.seats[0]?.unread).toBe(0);
    } finally {
      child.kill();
      senderProc.kill();
    }
  });
});
