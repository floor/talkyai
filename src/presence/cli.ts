import { presence, seats } from "./index.ts";

export async function run(argv: string[]): Promise<number> {
  const target = argv.find((a) => !a.startsWith("-"));
  const list = target ? [target] : seats().map((s) => s.seat);

  for (const seat of list) {
    const p = await presence(seat);
    console.log(`${p.seat}  ${p.state} since ${p.since} (${p.source})`);
  }
  return 0;
}
