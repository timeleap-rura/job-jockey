import { createHash } from "node:crypto";

// EventBridge Scheduler names are at most 64 characters of [0-9a-zA-Z-_.].
const MAX_LENGTH = 64;
const HASH_LENGTH = 8;

// "<job|pipeline>.<target>.<schedule>". Config names cannot contain dots, so this is unambiguous.
// Names that do not fit are truncated and suffixed with a hash of the full name.
export function schedulerNameFor(
  type: "job" | "pipeline",
  target: string,
  schedule: string,
): string {
  const name = `${type}.${target}.${schedule}`;
  if (name.length <= MAX_LENGTH) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, HASH_LENGTH);
  return `${name.slice(0, MAX_LENGTH - HASH_LENGTH - 1)}-${hash}`;
}
