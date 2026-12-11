import type { Decision } from "../quality/inspection.js";
import type { Result } from "./witness.js";

export interface Destination {
  name: string;
  families: number[];
  capacity: number;
  perBatch: number;
}
export interface Order {
  batch: number;
  destination: string;
  priority: number;
}
export interface Assignment {
  batch: number;
  family: number | null;
  amount: number | null;
  destination: string;
  state: "ready" | "held" | "missing" | "unsupported" | "over-limit";
  reason: string;
}
export interface Plan {
  assignments: Assignment[];
  destinations: { name: string; assigned: number; left: number; batches: number[] }[];
}

function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
}

function readDestinations(raw: unknown): Destination[] {
  if (!Array.isArray(raw) || raw.length > 64) throw new Error("invalid destination list");
  const names = new Set<string>();
  return raw.map(row => {
    if (!row || typeof row.name !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(row.name) ||
        names.has(row.name) || !validId(row.capacity) || !validId(row.perBatch) || row.perBatch > row.capacity ||
        !Array.isArray(row.families) || row.families.length === 0 || row.families.length > 128 ||
        !row.families.every(validId) || new Set(row.families).size !== row.families.length) {
      throw new Error("invalid destination");
    }
    names.add(row.name);
    return { name: row.name, capacity: row.capacity, perBatch: row.perBatch, families: row.families };
  });
}

function readOrders(raw: unknown): Order[] {
  if (!Array.isArray(raw) || raw.length > 2048) throw new Error("invalid order list");
  const numbers = new Set<number>();
  return raw.map(row => {
    if (!row || !validId(row.batch) || !validId(row.priority) || typeof row.destination !== "string" || numbers.has(row.batch)) {
      throw new Error("invalid or repeated order");
    }
    numbers.add(row.batch);
    return { batch: row.batch, priority: row.priority, destination: row.destination };
  });
}

export function parsePlan(raw: unknown): { destinations: Destination[]; orders: Order[] } {
  if (!raw || typeof raw !== "object" || !("destinations" in raw) || !("orders" in raw)) {
    throw new Error("invalid plan");
  }
  return { destinations: readDestinations(raw.destinations), orders: readOrders(raw.orders) };
}

function assign(order: Order, candidate: {
  family: number | null; amount: number; decision: Decision;
} | undefined, site: Destination | undefined, remaining: number): Assignment {
  const base = {
    batch: order.batch, destination: order.destination,
    family: candidate?.family ?? null, amount: candidate?.amount ?? null,
  };
  if (!candidate) return { ...base, state: "missing", reason: "no batch entry" };
  if (candidate.decision.state !== "accepted") {
    return { ...base, state: "held", reason: candidate.decision.reasons.join("; ") };
  }
  if (!site || !site.families.includes(candidate.family!)) {
    return { ...base, state: "unsupported", reason: "destination does not accept this material family" };
  }
  if (candidate.amount > site.perBatch || candidate.amount > remaining) {
    return { ...base, state: "over-limit", reason: "destination capacity exceeded" };
  }
  return { ...base, state: "ready", reason: "" };
}

export function plan(result: Result, input: ReturnType<typeof parsePlan>): Plan {
  const batches = new Map(result.batches.map(row => [
    row.trace.number,
    { family: row.trace.recipe?.value.family ?? null, amount: row.trace.amount, decision: row.decision },
  ]));
  const sites = new Map(input.destinations.map(row => [row.name, row]));
  const tracking = new Map(input.destinations.map(site => [site.name, {
    name: site.name, assigned: 0, left: site.capacity, batches: [] as number[],
  }]));
  const orders = [...input.orders].sort((a, b) => a.priority - b.priority || a.batch - b.batch);
  const assignments = orders.map(order => {
    const tally = tracking.get(order.destination);
    const assigned = assign(order, batches.get(order.batch), sites.get(order.destination), tally?.left ?? 0);
    if (assigned.state === "ready" && tally) {
      tally.assigned += assigned.amount!;
      tally.left -= assigned.amount!;
      tally.batches.push(order.batch);
    }
    return assigned;
  });
  return { assignments, destinations: [...tracking.values()] };
}
