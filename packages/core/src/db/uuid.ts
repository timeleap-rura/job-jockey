import { randomFillSync } from "node:crypto";

let lastMs = 0;
let counter = 0;

// UUIDv7 (RFC 9562): ids sort by creation time, which the retention (archived or never existed) and
// the trace ids rely on. Aurora DSQL has no uuidv7(), so ids are made here. Within a millisecond,
// the 12 bits after the version are a counter (method 1 of RFC 9562 §6.2), so ids made by one
// process stay in order.
export function uuidv7(now: number = Date.now()): string {
  let ms = Math.max(now, lastMs);
  if (ms === lastMs) {
    counter++;
    if (counter > 0xfff) {
      ms++;
      counter = 0;
    }
  } else {
    counter = 0;
  }
  lastMs = ms;

  const bytes = randomFillSync(new Uint8Array(16));
  for (let i = 0; i < 6; i++) bytes[i] = Math.floor(ms / 2 ** (8 * (5 - i))) & 0xff;
  bytes[6] = 0x70 | (counter >> 8);
  bytes[7] = counter & 0xff;
  bytes[8] = 0x80 | ((bytes[8] as number) & 0x3f);
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
