import { attempt } from "../shared/config.ts";

// Keep just the unfinished line, including when a UTF-8 character spans reads.
export const FRAME_LIMIT = 262_144;
export const newline = String.fromCharCode(10);

export async function* peerLines(input: AsyncIterable<Uint8Array | string>) {
  // Reserve one byte for a CR immediately before LF, even across chunks.
  const pending = Buffer.allocUnsafe(FRAME_LIMIT + 1), decoder = new TextDecoder("utf-8", { fatal: true });
  const decode = () => attempt(() => decoder.decode(pending.subarray(0, length)).replace(/\r$/, ""));
  let length = 0;
  for await (const data of input) {
    const chunk = typeof data === "string" ? Buffer.from(data) : data;
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf(10, start), end = lf < 0 ? chunk.length : lf;
      if (length + end - start > pending.length) return;
      pending.set(chunk.subarray(start, end), length);
      length += end - start;
      if (length > FRAME_LIMIT && pending[length - 1] !== 13) return;
      if (lf < 0) break;
      const line = decode();
      if (line === undefined) return;
      yield line;
      start = end + 1;
      length = 0;
    }
  }
}
