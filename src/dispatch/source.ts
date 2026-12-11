import { index } from "../capsule/layout.js";
import { decode, type Payload } from "../capsule/payload.js";
import type { Capsule, Locator } from "../capsule/intake.js";
import type { Witness } from "./witness.js";

export interface Original {
  position: Locator;
  value: Payload;
  original: string;
}
export interface Missing {
  position: Locator;
  reason: "missing" | "corrupt" | "changed" | "wrong-batch";
}
export interface Lookup {
  batch: number;
  found: Original[];
  failures: Missing[];
}

export function sourceLookup(input: Capsule[], witness: Witness, filter?: string): Lookup {
  const result: Lookup = { batch: witness.facts.batch, found: [], failures: [] };
  const available = new Map(input.map(x => [x.label, x.bytes]));
  if (available.size !== input.length) throw new Error("duplicate capsule label");
  const expected = new Map(witness.facts.sources.map(row => [row.label, row.digest]));
  const maps = new Map<string, ReturnType<typeof index> | null>();
  const positions = new Map<string, Map<number, ReturnType<typeof index>["entries"][number]>>();
  for (const ref of witness.facts.evidence) {
    if (filter !== undefined && ref.slot !== filter) continue;
    const bytes = available.get(ref.label);
    if (!bytes) {
      result.failures.push({ position: ref, reason: "missing" });
      continue;
    }
    if (!maps.has(ref.label)) {
      try {
        const value = index(bytes);
        maps.set(ref.label, value);
        positions.set(ref.label, new Map(value.entries.map(entry => [entry.offset, entry])));
      } catch {
        maps.set(ref.label, null);
      }
    }
    const actual = maps.get(ref.label);
    if (!actual) {
      result.failures.push({ position: ref, reason: "corrupt" });
      continue;
    }
    const position = positions.get(ref.label)?.get(ref.offset);
    if (actual.material !== expected.get(ref.label) || actual.serial.toString() !== ref.serial ||
        !position || position.fingerprint !== ref.digest || position.slot !== ref.slot ||
        position.edition !== ref.edition || position.size !== ref.size) {
      result.failures.push({ position: ref, reason: "changed" });
      continue;
    }
    if (position.batch !== result.batch) {
      result.failures.push({ position: ref, reason: "wrong-batch" });
      continue;
    }
    try {
      const payload = bytes.subarray(position.offset, position.offset + position.size);
      result.found.push({ position: ref, value: decode(position, payload), original: payload.toString("base64") });
    } catch {
      result.failures.push({ position: ref, reason: "corrupt" });
    }
  }
  return result;
}
