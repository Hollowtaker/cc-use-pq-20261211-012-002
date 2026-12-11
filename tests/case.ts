import { encode, type Payload } from "../src/capsule/payload.js";
import { wrap } from "../src/capsule/layout.js";
import type { Capsule } from "../src/capsule/intake.js";

export const batch = 23;
export function recipe(): Payload[] {
  return [
    { slot: "recipe", revision: 7, family: 2, phases: [4, 6], limit: 90 },
    { slot: "step", phase: 4, sequence: 1, start: 10, finish: 12, area: 600, amount: 25 },
    { slot: "step", phase: 6, sequence: 2, start: 12, finish: 19, area: 800, amount: 35 },
    { slot: "check", first: 1, last: 2, result: "accept", measured: 81 },
    { slot: "close", count: 2, last: 2, amount: 60 },
  ];
}
export function capsule(label: string, serial: bigint, rows: Payload[], id = batch): Capsule {
  return { label, bytes: wrap(serial, rows.map((row, i) => encode(id, i % 2 ? 1 : 2, row))) };
}
