import type { Batch } from "./replay.js";
import type { Result } from "../dispatch/witness.js";

export interface Entry {
  batch: number;
  state: "not-replayed" | "partially-replayed" | "awaiting-inspection" | "held";
  completed: [number, number] | null;
  missingInspection: [number, number][];
  byRecord: { label: string; kind: string; trace: number[] }[];
  reasons: string[];
}

function gaps(batch: Batch, checked: Set<number>): [number, number][] {
  const intervals: [number, number][] = [];
  for (const row of batch.steps) {
    const sequence = row.step.sequence;
    if (checked.has(sequence)) continue;
    const previous = intervals.at(-1);
    if (previous && previous[1] === sequence - 1) previous[1] = sequence;
    else intervals.push([sequence, sequence]);
  }
  return intervals;
}

function locators(batch: Batch): Entry["byRecord"] {
  const result = new Map<string, Entry["byRecord"][number]>();
  for (const record of batch.observed) {
    if (record.status === "applied") continue;
    for (const source of record.sources) {
      const key = source.label + ":" + record.status;
      let line = result.get(key);
      if (!line) {
        line = { label: source.label, kind: record.status, trace: [] };
        result.set(key, line);
      }
      if (line.trace.at(-1) !== record.sequence) line.trace.push(record.sequence);
    }
  }
  return [...result.values()].sort((a, b) => a.label.localeCompare(b.label) || a.kind.localeCompare(b.kind));
}

export function exceptions(result: Result): Entry[] {
  const output: Entry[] = [];
  for (const row of result.batches) {
    if (row.decision.state !== "held") continue;
    const trace = row.trace;
    const waiting = gaps(trace, new Set(row.decision.covered));
    const state = !trace.steps.length ? "not-replayed" : trace.problems.length ? "partially-replayed" :
      waiting.length ? "awaiting-inspection" : "held";
    output.push({
      batch: trace.number,
      state,
      completed: trace.steps.length ? [trace.steps[0].step.sequence, trace.steps.at(-1)!.step.sequence] : null,
      missingInspection: waiting,
      byRecord: locators(trace),
      reasons: [...new Set(row.decision.reasons)],
    });
  }
  return output;
}
