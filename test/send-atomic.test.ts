import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TalkyHub } from "../src/delivery/hub.ts";
import { uuidv7 } from "../src/shared/config.ts";

describe("Transactional send atomicity", () => {
  let home: string;
  let sock: string;
  let hub: TalkyHub;

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "talky-atomic-"));
    process.env.TALKYAI_HOME = home;
    sock = path.join(home, "hub.sock");
    hub = new TalkyHub();
    await hub.start();
  });

  afterAll(() => {
    hub.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function joinSeat(seat: string) {
    const r = await fetch("http://localhost/v0/join", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seat, groups: [], pid: process.pid, machine: os.hostname(), cwd: process.cwd(), cli: "claude", joinedAt: new Date().toISOString() }),
    });
    expect(r.status).toBe(200);
    return (await r.json()) as { epoch: number };
  }

  test("group send rolls back message, away, and all receipts when a later receipt write fails", async () => {
    const machine = os.hostname();
    const join = async (seat: string, groups: string[]) => {
      const r = await fetch("http://localhost/v0/join", {
        method: "POST",
        unix: sock,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seat,
          epoch: 1,
          groups,
          pid: process.pid,
          machine,
          cwd: process.cwd(),
          cli: "claude",
          joinedAt: new Date().toISOString(),
          lastSeen: new Date().toISOString(),
        }),
      });
      expect(r.status).toBe(200);
      return (await r.json()) as { epoch: number };
    };

    const s = await join("s@grp", ["@grp"]);
    await join("r1@grp", ["@grp"]);
    await join("r2@grp", ["@grp"]);

    const awayRes = await fetch("http://localhost/v0/away", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seat: "s@grp", epoch: s.epoch, reason: "lunch" }),
    });
    expect(awayRes.status).toBe(200);

    const raw = new Database(path.join(home, "hub.db"));
    raw.exec(`
      CREATE TRIGGER fail_second_receipt BEFORE INSERT ON receipts
      WHEN NEW.seat = 'r2@grp'
      BEGIN
        SELECT RAISE(ABORT, 'simulated mid-send failure');
      END;
    `);

    const messageId = uuidv7();
    const failedSend = await fetch("http://localhost/v0/send", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messageId,
        seat: "s@grp",
        epoch: s.epoch,
        to: "@grp",
        text: "atomic check",
      }),
    });
    expect(failedSend.status).toBe(500);

    const msgCount = (raw.prepare("SELECT COUNT(*) AS c FROM messages WHERE message_id = ?").get(messageId) as { c: number }).c;
    const rcptCount = (raw.prepare("SELECT COUNT(*) AS c FROM receipts WHERE message_id = ?").get(messageId) as { c: number }).c;
    const awayRow = raw.prepare("SELECT away FROM seats WHERE seat = 's@grp'").get() as { away: string | null };
    expect(msgCount).toBe(0);
    expect(rcptCount).toBe(0);
    expect(awayRow.away).toBe("lunch");

    raw.exec("DROP TRIGGER fail_second_receipt;");
    raw.close();

    const okSend = await fetch("http://localhost/v0/send", {
      method: "POST",
      unix: sock,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messageId,
        seat: "s@grp",
        epoch: s.epoch,
        to: "@grp",
        text: "atomic check",
      }),
    });
    expect(okSend.status).toBe(200);
    const okBody = (await okSend.json()) as { recipients: Array<{ seat: string }> };
    expect(okBody.recipients.map((r) => r.seat).sort()).toEqual(["r1@grp", "r2@grp"]);
  });

  test("a post-commit notified failure keeps the message and waiter while send returns 200", async () => {
    const sender = await joinSeat("postcommit-s@atomic");
    const receiver = await joinSeat("postcommit-r@atomic");
    const waitP = fetch(`http://localhost/v0/wait?seat=postcommit-r%40atomic&epoch=${receiver.epoch}&mode=listener&timeout=1`, { unix: sock });
    await Bun.sleep(50);

    const raw = new Database(path.join(home, "hub.db"));
    raw.exec(`CREATE TRIGGER fail_notified BEFORE UPDATE OF notified_at ON receipts
      WHEN NEW.notified_at IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'simulated notified failure'); END;`);
    const messageId = uuidv7();
    try {
      const sent = await fetch("http://localhost/v0/send", {
        method: "POST",
        unix: sock,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageId, seat: "postcommit-s@atomic", epoch: sender.epoch, to: "postcommit-r@atomic", text: "keep committed" }),
      });
      expect(sent.status).toBe(200);
      const body = (await sent.json()) as { recipients: Array<{ push: string }> };
      expect(body.recipients[0].push).not.toBe("notified");
      expect((raw.prepare("SELECT COUNT(*) AS c FROM messages WHERE message_id = ?").get(messageId) as { c: number }).c).toBe(1);
      expect((raw.prepare("SELECT notified_at AS at FROM receipts WHERE message_id = ?").get(messageId) as { at: string | null }).at).toBeNull();
    } finally {
      raw.exec("DROP TRIGGER fail_notified;");
      raw.close();
    }
    expect((await waitP).status).toBe(204);
  });
});
