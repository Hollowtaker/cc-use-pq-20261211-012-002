import type { Result } from "../dispatch/witness.js";
import type { Batch } from "./replay.js";

export interface Delta {
  batch: number;
  previous: string;
  current: string;
  previousAmount: number | null;
  currentAmount: number | null;
  phases: { sequence: number; state: "new" | "lost" | "changed"; previous: number | null; current: number | null }[];
  newReasons: string[];
  resolvedReasons: string[];
}

function stageStatus(row: Result["batches"][number] | undefined): string {
  return row?.decision.state ?? "missing";
}

function changedStages(first: Batch | undefined, second: Batch | undefined): Delta["phases"] {
  const a = new Map((first?.steps ?? []).map(row => [row.step.sequence, row.step]));
  const b = new Map((second?.steps ?? []).map(row => [row.step.sequence, row.step]));
  const sequences = [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => x - y);
  const changes: Delta["phases"] = [];
  for (const sequence of sequences) {
    const previous = a.get(sequence);
    const current = b.get(sequence);
    if (previous && current && previous.phase === current.phase && previous.area === current.area &&
        previous.amount === current.amount && previous.start === current.start && previous.finish === current.finish) {
      continue;
    }
    changes.push({
      sequence, state: !previous ? "new" : !current ? "lost" : "changed",
      previous: previous?.amount ?? null, current: current?.amount ?? null,
    });
  }
  return changes;
}

export function changes(previous: Result, current: Result): Delta[] {
  const before = new Map(previous.batches.map(row => [row.trace.number, row]));
  const after = new Map(current.batches.map(row => [row.trace.number, row]));
  const numbers = [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => a - b);
  const result: Delta[] = [];
  for (const batch of numbers) {
    const left = before.get(batch);
    const right = after.get(batch);
    const a = new Set(left?.decision.reasons ?? []);
    const b = new Set(right?.decision.reasons ?? []);
    const phases = changedStages(left?.trace, right?.trace);
    const newReasons = [...b].filter(reason => !a.has(reason));
    const resolvedReasons = [...a].filter(reason => !b.has(reason));
    const preceding = stageStatus(left);
    const upcoming = stageStatus(right);
    const previousAmount = left?.trace.amount ?? null;
    const currentAmount = right?.trace.amount ?? null;
    if (preceding === upcoming && previousAmount === currentAmount && !phases.length &&
        !newReasons.length && !resolvedReasons.length) continue;
    result.push({
      batch, previous: preceding, current: upcoming, previousAmount, currentAmount,
      phases, newReasons, resolvedReasons,
    });
  }
  return result;
}
