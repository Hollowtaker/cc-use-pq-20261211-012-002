import type { Capsule } from "../capsule/intake.js";
import { hash } from "../capsule/layout.js";
import type { Assignment, Plan } from "./plan.js";
import { issue, reopen, type Witness } from "./witness.js";

export interface Ticket {
  version: "coating-dispatch/1";
  site: string;
  issuedAt: number;
  batches: Witness[];
  units: number;
  digest: string;
}
export interface Handover {
  site: string;
  accepted: number[];
  rejected: { batch: number; reason: string }[];
}
export interface Acknowledgment {
  version: "coating-ack/1";
  ticket: string;
  site: string;
  receivedAt: number;
  boxes: { batch: number; units: number; witness: string }[];
}

function ticketDigest(ticket: Omit<Ticket, "digest">): string {
  const { version, site, issuedAt, batches, units } = ticket;
  return hash(Buffer.from(JSON.stringify({
    version, site, issuedAt, units, batches: batches.map(w => [w.facts.batch, w.facts.amount, w.signature]),
  }))).toString("hex");
}

function validateTicket(ticket: Ticket): boolean {
  const { site, issuedAt, units, batches, version } = ticket;
  if (version !== "coating-dispatch/1" || typeof site !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(site) ||
      !Number.isSafeInteger(issuedAt) || issuedAt < 0 || !Number.isSafeInteger(units) || units < 0 ||
      !Array.isArray(batches) || batches.length === 0 || batches.length > 128) {
    return false;
  }
  const seen = new Set<number>();
  let total = 0;
  for (const item of batches) {
    if (!item?.facts || !Number.isInteger(item.facts.batch) || item.facts.batch < 1 ||
        !Number.isSafeInteger(item.facts.amount) || item.facts.amount < 1 || seen.has(item.facts.batch) ||
        typeof item.signature !== "string" || !/^[a-f0-9]{64}$/.test(item.signature)) {
      return false;
    }
    seen.add(item.facts.batch);
    total += item.facts.amount;
  }
  return total === units && ticket.digest === ticketDigest(ticket);
}

export function handover(input: Capsule[], planned: Plan, site: string, issuedAt: number): Ticket {
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) throw new Error("invalid dispatch time");
  const forSite = planned.destinations.find(d => d.name === site);
  if (!forSite || forSite.batches.length === 0 || forSite.batches.length > 128) throw new Error("no eligible dispatch");
  const assignments = new Map(planned.assignments.map(row => [row.batch, row]));
  const witnesses = forSite.batches.map(batch => {
    const row = assignments.get(batch);
    if (!row || row.destination !== site || row.state !== "ready") throw new Error("assignment changed");
    const proof = issue(input, batch);
    if (proof.facts.family !== row.family || proof.facts.amount !== row.amount) {
      throw new Error("material differs from dispatch plan");
    }
    return proof;
  });
  const payload = {
    version: "coating-dispatch/1" as const, site, issuedAt, batches: witnesses,
    units: witnesses.reduce((total, row) => total + row.facts.amount, 0),
  };
  if (payload.units !== forSite.assigned || new Set(forSite.batches).size !== forSite.batches.length) {
    throw new Error("assignment total differs");
  }
  if (Buffer.byteLength(JSON.stringify(payload)) > 1024 * 1024) throw new Error("dispatch exceeds ticket budget");
  return { ...payload, digest: ticketDigest(payload) };
}

export function checkHandover(ticket: Ticket, site: string, input: Capsule[]): Handover {
  const result: Handover = { site, accepted: [], rejected: [] };
  if (ticket.site !== site || !validateTicket(ticket)) throw new Error("ticket scope or digest differs");
  for (const item of ticket.batches) {
    const receipt = reopen(input, item);
    if (receipt.verified) result.accepted.push(item.facts.batch);
    else result.rejected.push({ batch: item.facts.batch, reason: receipt.reason ?? "unknown" });
  }
  return result;
}

export function acknowledge(ticket: Ticket, ack: Acknowledgment) {
  if (!validateTicket(ticket) || ack.version !== "coating-ack/1" || ack.ticket !== ticket.digest ||
      ack.site !== ticket.site || !Number.isSafeInteger(ack.receivedAt) || ack.receivedAt < ticket.issuedAt ||
      !Array.isArray(ack.boxes) || ack.boxes.length > 256) {
    throw new Error("acknowledgment does not match dispatch");
  }
  const expected = new Map(ticket.batches.map(row => [row.facts.batch, row]));
  const rows = new Map<number, Acknowledgment["boxes"]>();
  const unexpected = new Set<number>();
  for (const line of ack.boxes) {
    if (!Number.isInteger(line.batch) || line.batch < 1 || !Number.isSafeInteger(line.units) || line.units < 0 ||
        typeof line.witness !== "string" || !/^[a-f0-9]{64}$/.test(line.witness)) {
      throw new Error("malformed acknowledgment item");
    }
    if (!expected.has(line.batch)) {
      unexpected.add(line.batch);
      continue;
    }
    const collection = rows.get(line.batch) ?? [];
    if (!collection.some(item => item.units === line.units && item.witness === line.witness)) collection.push(line);
    rows.set(line.batch, collection);
  }
  const confirmed: number[] = [];
  const missing: number[] = [];
  const conflicting: number[] = [];
  let acknowledgedUnits = 0;
  for (const [batch, item] of expected) {
    const found = rows.get(batch);
    if (!found?.length) missing.push(batch);
    else if (found.length > 1 || item.signature !== found[0].witness || item.facts.amount !== found[0].units) {
      conflicting.push(batch);
    } else {
      confirmed.push(batch);
      acknowledgedUnits += item.facts.amount;
    }
  }
  return {
    ticket: ticket.digest, site: ticket.site, confirmed, missing, conflicting,
    unexpected: [...unexpected].sort((a, b) => a - b),
    acknowledgedUnits, complete: !missing.length && !conflicting.length && !unexpected.size,
  };
}

export function unresolvedOrders(plan: Plan): Assignment[] {
  return plan.assignments.filter(row => row.state !== "ready");
}
