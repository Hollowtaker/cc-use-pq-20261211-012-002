import type { Decision } from "./inspection.js";
import type { Batch } from "./replay.js";
import type { Result } from "../dispatch/witness.js";

export interface Pending {
  batch: number;
  missing: ("recipe" | "steps" | "inspection" | "close")[];
  blockingMessages: string[];
  earliestGap?: number;
}
export interface Shift {
  accepted: { batch: number; family: number; amount: number }[];
  pending: Pending[];
  amountByFamily: { family: number; units: number }[];
  unavailable: string[];
}

function collectMissing(batch: Batch, outcome: Decision): Pending {
  const { steps, recipe, close } = batch;
  const pending: Pending = { batch: batch.number, missing: [], blockingMessages: outcome.reasons };
  if (!recipe) pending.missing.push("recipe");
  if (!close) pending.missing.push("close");
  const gap = batch.observed.find(row => row.status !== "applied");
  if (gap || recipe && steps.length % recipe.value.phases.length !== 0 || !steps.length) {
    pending.missing.push("steps");
    pending.earliestGap = gap ? Math.min(steps.length + 1, gap.sequence) : steps.length + 1;
  }
  if (outcome.covered.length !== steps.length || outcome.reasons.some(reason => reason.includes("inspection"))) {
    pending.missing.push("inspection");
  }
  return pending;
}

export function shift(result: Result): Shift {
  const accepted: Shift["accepted"] = [];
  const pending: Pending[] = [];
  const amounts = new Map<number, number>();
  for (const batch of result.batches) {
    if (batch.decision.state === "held") {
      pending.push(collectMissing(batch.trace, batch.decision));
      continue;
    }
    const { number, recipe, amount } = batch.trace;
    const family = recipe!.value.family;
    accepted.push({ batch: number, family, amount });
    amounts.set(family, (amounts.get(family) ?? 0) + amount);
  }
  const amountByFamily = [...amounts.entries()].sort(([a],[b]) => a - b)
    .map(([family, units]) => ({ family, units }));
  return {
    accepted, pending, amountByFamily,
    unavailable: result.capsules.filter(row => !row.closed || row.problem || row.rejected.length).map(row => row.label),
  };
}
