import type { Item, Locator } from "../capsule/intake.js";
import type { Check, Close, Payload, Recipe, Step } from "../capsule/payload.js";

export interface Applied {
  step: Step;
  source: Locator;
}
export interface Batch {
  number: number;
  recipe?: Item<Recipe>;
  steps: Applied[];
  observed: { sequence: number; status: "applied" | "conflict" | "incomplete" | "out-of-order" | "wrong-phase"; sources: Locator[] }[];
  checks: Item<Check>[];
  close?: Item<Close>;
  problems: string[];
  amount: number;
}

function select<S extends Payload["slot"]>(rows: Item[], slot: S): Item<Extract<Payload, { slot: S }>>[] {
  return rows.filter((row): row is Item<Extract<Payload, { slot: S }>> => row.value.slot === slot);
}

function groups<T>(input: T[], key: (row: T) => number): Map<number, T[]> {
  const map = new Map<number, T[]>();
  for (const item of input) {
    const group = map.get(key(item));
    if (group) group.push(item);
    else map.set(key(item), [item]);
  }
  return map;
}

function singleton<T extends Payload>(rows: Item<T>[]): Item<T> | undefined {
  const usable = rows.filter(row => row.closedCapsule);
  if (!usable.length || new Set(usable.map(row => JSON.stringify(row.value))).size !== 1) return undefined;
  return usable[0];
}

export function replay(number: number, rows: Item[]): Batch {
  const result: Batch = { number, steps: [], observed: [], checks: select(rows, "check"), problems: [], amount: 0 };
  const recipe = singleton(select(rows, "recipe"));
  if (!recipe) {
    result.problems.push("missing or conflicting closed recipe");
    return result;
  }
  result.recipe = recipe;
  const stepGroups = groups(select(rows, "step"), row => row.value.sequence);
  let previousFinish = 0;
  let expectedSequence = 1;
  for (const sequence of [...stepGroups.keys()].sort((a, b) => a - b)) {
    const group = stepGroups.get(sequence)!;
    const choice = singleton(group);
    const sources = group.map(row => row.from);
    let status: Batch["observed"][number]["status"];
    if (!choice) {
      status = group.some(row => row.closedCapsule) ? "conflict" : "incomplete";
    } else if (sequence !== expectedSequence || choice.value.start < previousFinish) {
      status = "out-of-order";
    } else if (choice.value.phase !== recipe.value.phases[(sequence - 1) % recipe.value.phases.length]) {
      status = "wrong-phase";
    } else {
      status = "applied";
      expectedSequence++;
      previousFinish = choice.value.finish;
      result.amount += choice.value.amount;
      result.steps.push({ step: choice.value, source: choice.from });
    }
    result.observed.push({ sequence, status, sources });
  }
  if (result.observed.some(row => row.status !== "applied")) result.problems.push("unresolved stage records");
  if (!result.steps.length || result.steps.length % recipe.value.phases.length !== 0) {
    result.problems.push("recipe sequence incomplete");
  }
  const close = singleton(select(rows, "close"));
  if (!close) {
    result.problems.push("missing or conflicting closed declaration");
  } else {
    result.close = close;
    if (close.value.last !== expectedSequence - 1 || close.value.count !== result.steps.length ||
        close.value.amount !== result.amount) {
      result.problems.push("declared total differs from replay");
    }
  }
  return result;
}
