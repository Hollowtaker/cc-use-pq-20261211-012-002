import type { Result } from "../dispatch/witness.js";

export interface Row {
  batch: number;
  family: number | null;
  phase: number;
  sequence: number;
  area: number;
  start: number;
  finish: number;
  amount: number;
  inspection: "clear" | "unconfirmed";
}
export interface Totals {
  batches: number;
  phases: number;
  appliedArea: number;
  material: number;
  rows: Row[];
}

export function operatingReport(
  result: Result, start: number, end: number, family?: number, limit = 16_000,
): Totals {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end ||
      (family !== undefined && (!Number.isInteger(family) || family < 1)) ||
      !Number.isInteger(limit) || limit < 1 || limit > 100_000) throw new Error("invalid reporting interval");
  const rows: Row[] = [];
  let appliedArea = 0;
  let material = 0;
  const batches = new Set<number>();
  const sectors = new Set<number>();
  for (const batch of result.batches) {
    const key = batch.trace.recipe?.value.family ?? null;
    if (family !== undefined && key !== family) continue;
    const clear = new Set(batch.decision.covered);
    for (const row of batch.trace.steps) {
      const step = row.step;
      if (step.finish <= start || step.start >= end) continue;
      if (rows.length >= limit) throw new Error("too many reporting rows");
      rows.push({
        batch: batch.trace.number, family: key, phase: step.phase, sequence: step.sequence,
        area: step.area, amount: step.amount, start: step.start, finish: step.finish,
        inspection: clear.has(step.sequence) ? "clear" : "unconfirmed",
      });
      appliedArea += step.area;
      material += step.amount;
      batches.add(batch.trace.number);
      sectors.add(step.phase);
    }
  }
  rows.sort((a, b) => a.start - b.start || a.batch - b.batch || a.sequence - b.sequence);
  return { batches: batches.size, phases: sectors.size, appliedArea, material, rows };
}

export function csvReport(report: Totals, cap: number): string {
  if (!Number.isInteger(cap) || cap < 80 || cap > 8 * 1024 * 1024) throw new Error("invalid output limit");
  const header = "batch,family,phase,sequence,area,start,finish,amount,inspection\n";
  let length = header.length;
  const rows = [header];
  for (const row of report.rows) {
    const values = [
      row.batch, row.family ?? "", row.phase, row.sequence, row.area,
      row.start, row.finish, row.amount, row.inspection,
    ];
    const line = values.join(",") + "\n";
    length += line.length;
    if (length > cap) throw new Error("report exceeds output limit");
    rows.push(line);
  }
  return rows.join("");
}
