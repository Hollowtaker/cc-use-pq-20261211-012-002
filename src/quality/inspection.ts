import type { Item, Locator } from "../capsule/intake.js";
import type { Check } from "../capsule/payload.js";
import type { Batch } from "./replay.js";

export interface Decision {
  batch: number;
  state: "accepted" | "held";
  covered: number[];
  measuredMaximum: number | null;
  reasons: string[];
  evidence: Locator[];
}

export function evaluate(batch: Batch): Decision {
  const result: Decision = {
    batch: batch.number, state: "held", covered: [], measuredMaximum: null,
    reasons: [...batch.problems], evidence: [],
  };
  if (!batch.recipe || !batch.close || !batch.steps.length) return result;
  const { limit } = batch.recipe.value;
  const checks: Item<Check>[] = batch.checks.filter(item => item.closedCapsule);
  const covered = new Set<number>();
  const selected: Locator[] = [];
  const last = batch.steps.at(-1)!.step.sequence;
  for (const check of checks) {
    const { first, last: end, measured, result: mark } = check.value;
    if (end > last) {
      result.reasons.push("inspection extends beyond completed stages");
      continue;
    }
    if (mark === "hold" || measured > limit) {
      result.reasons.push("inspection did not clear " + first + "–" + end);
      continue;
    }
    for (let n = first; n <= end; n++) covered.add(n);
    result.measuredMaximum = Math.max(result.measuredMaximum ?? 0, measured);
    selected.push(check.from);
  }
  result.covered = [...covered].sort((a, b) => a - b);
  if (result.covered.length !== batch.steps.length) result.reasons.push("inspection does not cover all stages");
  if (result.reasons.length) return result;
  result.evidence = [batch.recipe.from, ...batch.steps.map(row => row.source), ...selected, batch.close.from];
  result.state = "accepted";
  return result;
}
