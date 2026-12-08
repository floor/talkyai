import { TalkingHub } from "../delivery/hub.ts";

export async function runHub(_argv: string[]): Promise<number> {
  const hub = new TalkingHub();
  await hub.start();

  const stop = () => {
    hub.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  // Keep process alive
  await new Promise(() => {});
  return 0;
}
