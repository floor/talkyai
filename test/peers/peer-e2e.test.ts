import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");

async function cli(env: Record<string, string>, args: string[]) {
  const proc = Bun.spawn(["bun", cliPath, ...args], { stdout: "pipe", stderr: "pipe", env });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exit };
}

async function until<T>(fn: () => Promise<T | null>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown = null;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last as T;
    await Bun.sleep(40);
  }
  throw new Error(`timeout ${JSON.stringify(last)}`);
}

async function startHub(home: string, name: string) {
  const env = { ...process.env, TALKYAI_HOME: home, TALKY_HUB_NAME: name, TALKY_ALLOW_LINK_CMD: "1" } as Record<string, string>;
  const proc = Bun.spawn(["bun", cliPath, "hub"], { stdout: "ignore", stderr: "ignore", env });
  const sock = path.join(home, "hub.sock");
  for (let i = 0; i < 80; i++) {
    if (fs.existsSync(sock)) {
      try {
        if ((await fetch("http://localhost/v0/health", { unix: sock })).ok) return { proc, env, sock };
      } catch { /* hub still binding */ }
    }
    await Bun.sleep(25);
  }
  proc.kill();
  throw new Error(`hub ${name} did not start`);
}

async function stop(proc: { kill: (sig?: string | number) => void; exited: Promise<number> } | null) {
  if (!proc) return;
  try { proc.kill(); } catch { /* already gone */ }
  await Promise.race([proc.exited, Bun.sleep(1500)]);
  try { proc.kill("SIGKILL"); } catch { /* already gone */ }
  await proc.exited.catch(() => 0);
}

test("two hubs link through talky peer, deliver a waited send, and deliver again after unlink", async () => {
  const homeA = fs.mkdtempSync(path.join(os.tmpdir(), "talky-e2e-a-"));
  const homeB = fs.mkdtempSync(path.join(os.tmpdir(), "talky-e2e-b-"));
  let hubA: Awaited<ReturnType<typeof startHub>> | null = null;
  let hubB: Awaited<ReturnType<typeof startHub>> | null = null;
  try {
    hubA = await startHub(homeA, "alpha");
    hubB = await startHub(homeB, "beta");
    const envA = hubA.env;
    const envB = hubB.env;
    const joinedA = await cli(envA, ["join", "ann@lab", "--cli", "claude", "--pid", String(process.pid)]);
    const joinedB = await cli(envB, ["join", "bob@lab", "--cli", "claude", "--pid", String(process.pid)]);
    expect(joinedA.exit).toBe(0);
    expect(joinedB.exit).toBe(0);

    const cmd = JSON.stringify(["env", `TALKYAI_HOME=${homeB}`, "bun", cliPath, "peer"]);
    const link = await cli(envA, ["link", "hub-b", "--cmd-json", cmd]);
    expect(link.exit).toBe(0);
    expect(link.stdout).toMatch(/hub-b  id=[0-9a-f-]{36}  name=beta/);
    const peerId = link.stdout.match(/id=([0-9a-f-]{36})/i)?.[1];
    expect(peerId).toBeTruthy();

    const links = await cli(envA, ["links"]);
    expect(links.exit).toBe(0);
    const linked = links.stdout.split("\n").find((line) => line.startsWith("hub-b "));
    expect(linked).toContain(`id=${peerId}`);
    expect(linked).toContain("name=beta");
    expect(linked).toContain("state=connected");
    expect(linked).toMatch(/last=\d+s/);

    await until(async () => {
      const present = await cli(envA, ["who"]);
      return present.stdout.includes("bob@lab") ? present : null;
    });

    const sendProc = Bun.spawn(
      ["bun", cliPath, "send", "--as", "ann@lab", "--wait=15", "bob@lab", "cross the link"],
      { stdout: "pipe", stderr: "pipe", env: envA },
    );
    const sendOut = new Response(sendProc.stdout).text();
    const sendErr = new Response(sendProc.stderr).text();
    const read = await until(async () => {
      const unread = await cli(envB, ["unread", "--as", "bob@lab"]);
      return unread.stdout.includes("cross the link") ? unread : null;
    });
    expect(read.exit).toBe(0);
    expect(await sendProc.exited).toBe(0);
    const sendStdout = await sendOut;
    const sendStderr = await sendErr;
    expect(sendStderr).toBe("");
    const messageId = sendStdout.trim().split("\n")[0];
    expect(messageId).toMatch(/^[0-9a-f-]{36}$/i);
    const receipts = await cli(envA, ["receipts", messageId]);
    expect(receipts.exit).toBe(0);
    expect(receipts.stdout).toContain("bob@lab");
    expect(receipts.stdout).toContain("sent=");
    expect(receipts.stdout).toContain("delivered=");
    expect(receipts.stdout).toContain("read=");

    const who = await cli(envA, ["who", "--all"]);
    expect(who.exit).toBe(0);
    expect(who.stdout).toContain("ann@lab");
    expect(who.stdout).toContain("bob@lab");
    const machines = who.stdout.split("\n").filter((line) => line.startsWith("Machine:"));
    expect(machines.length).toBeGreaterThanOrEqual(2);
    expect(who.stdout).toContain('link="local"');
    expect(who.stdout).toContain('link="hub-b"');

    const unlinked = await cli(envA, ["unlink", "hub-b"]);
    expect(unlinked.exit).toBe(0);
    expect(unlinked.stdout).toContain("unlinked hub-b");
    const down = await cli(envA, ["links"]);
    const downLine = down.stdout.split("\n").find((line) => line.startsWith("hub-b "));
    expect(downLine).toContain("state=inactive");

    const queued = await cli(envA, ["send", "--as", "ann@lab", "bob@lab", "while down"]);
    expect(queued.exit).not.toBe(0);
    expect(queued.stdout).not.toContain("queued");

    const linksB = await cli(envB, ["links"]);
    const peerLine = linksB.stdout.split("\n").find((line) => line.startsWith("peer:"));
    const idA = peerLine?.match(/id=([0-9a-f-]{36})/i)?.[1] || "";
    expect(idA).toBeTruthy();
    const rearm = await cli(envB, ["link", idA]);
    expect(rearm.exit).toBe(0);
    const again = await cli(envA, ["link", "hub-b", "--cmd-json", cmd]);
    expect(again.exit).toBe(0);
    expect(again.stdout).toMatch(/hub-b  id=[0-9a-f-]{36}  name=beta/);
    await until(async () => {
      const present = await cli(envA, ["who"]);
      return present.stdout.includes("bob@lab") ? present : null;
    });
    const back = cli(envA, ["send", "--as", "ann@lab", "--wait=15", "bob@lab", "back online"]);
    const restored = await until(async () => {
      const unread = await cli(envB, ["unread", "--as", "bob@lab"]);
      return unread.stdout.includes("back online") ? unread : null;
    });
    expect(restored.exit).toBe(0);
    expect((await back).exit).toBe(0);

    // Revoke on the accepting side and verify the configured dialer observes it.
    expect((await cli(envB, ["unlink", idA])).exit).toBe(0);
    await until(async () => {
      const current = await cli(envA, ["links"]);
      return current.stdout.includes("state=inactive") && current.stdout.includes("error=unlinked") ? current : null;
    });
    expect((await cli(envA, ["who"])).stdout).not.toContain("bob@lab");
    expect((await cli(envB, ["link", idA])).exit).toBe(0);
    expect((await cli(envA, ["link", peerId!])).exit).toBe(0);
  } finally {
    await stop(hubA?.proc ?? null);
    await stop(hubB?.proc ?? null);
    fs.rmSync(homeA, { recursive: true, force: true });
    fs.rmSync(homeB, { recursive: true, force: true });
  }
}, 30000);
