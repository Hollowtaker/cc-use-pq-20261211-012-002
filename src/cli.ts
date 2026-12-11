import { lstat, readFile, writeFile } from "node:fs/promises";
import { loadManifest, readWitness, saveWitness } from "./dispatch/files.js";
import { issue, reopen, review } from "./dispatch/witness.js";
import { sourceLookup } from "./dispatch/source.js";
import { shift } from "./quality/shift.js";
import { depot, readDepot, select } from "./capsule/depot.js";
import { exceptions } from "./quality/exceptions.js";
import { changes } from "./quality/compare.js";
import { csvReport, operatingReport } from "./quality/report.js";
import { parsePlan, plan } from "./dispatch/plan.js";
import { openBundle, packTicket, type Bundle } from "./dispatch/compact.js";
import { acknowledge, checkHandover, handover, type Acknowledgment, type Ticket } from "./dispatch/handover.js";
import { reconcile } from "./capsule/salvage.js";

function batchNumber(raw: string): number {
  const result = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || result > 0xffffffff) throw new Error("invalid batch number");
  return result;
}

function numeric(raw: string): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) throw new Error("expected nonnegative integer");
  return value;
}

async function readJson(path: string, limit = 1024 * 1024): Promise<unknown> {
  const file = await lstat(path);
  if (!file.isFile() || file.size > limit) throw new Error("invalid JSON file");
  const data = await readFile(path, "utf8");
  if (Buffer.byteLength(data) > limit) throw new Error("invalid JSON file");
  return JSON.parse(data);
}

function output(value: unknown): void {
  console.log(JSON.stringify(value));
}

function operands(args: string[], count: number): void {
  if (args.length !== count) throw new Error("wrong number of arguments");
}

async function operational(args: string[]): Promise<boolean> {
  const [action, manifest, first, second, third, fourth] = args;
  if (action === "exceptions") {
    operands(args, 2);
    output(exceptions(review(await loadManifest(manifest))));
    return true;
  }
  if (action === "reconcile") {
    operands(args, 2);
    const reports = reconcile(await loadManifest(manifest));
    if (reports.some(report => report.pending.length || report.conflicts.length ||
        report.batches.some(batch => batch.state === "held"))) {
      process.exitCode = 1;
    }
    output({ capsules: reports });
    return true;
  }
  if (action === "delta") {
    operands(args, 3);
    output(changes(review(await loadManifest(manifest)), review(await loadManifest(first))));
    return true;
  }
  if (action === "inventory") {
    operands(args, 6);
    const supplies = await loadManifest(manifest);
    output(depot(first, numeric(second), numeric(third), supplies.map(capsule => ({ capsule, arrived: numeric(fourth) }))));
    return true;
  }
  if (action === "as-of") {
    operands(args, 4);
    const goods = select(readDepot(await readJson(first)), await loadManifest(manifest), numeric(second));
    output({ ...goods, eligible: goods.eligible.map(row => row.label), shift: shift(review(goods.eligible)) });
    return true;
  }
  if (action === "report") {
    operands(args, 6);
    const report = operatingReport(review(await loadManifest(manifest)), numeric(first), numeric(second),
      third === "*" ? undefined : batchNumber(third));
    process.stdout.write(csvReport(report, numeric(fourth)));
    return true;
  }
  if (action === "plan" || action === "handover") {
    operands(args, action === "plan" ? 3 : 6);
    const input = await loadManifest(manifest);
    const planned = plan(review(input), parsePlan(await readJson(first)));
    if (action === "plan") output(planned);
    else {
      const ticket = handover(input, planned, second, numeric(third));
      await writeFile(fourth, JSON.stringify(ticket) + "\n", { flag: "wx" });
      output({ digest: ticket.digest, units: ticket.units });
    }
    return true;
  }
  if (action === "check-ticket") {
    operands(args, 4);
    const ticket = await readJson(first) as Ticket;
    const checked = checkHandover(ticket, second, await loadManifest(manifest));
    if (checked.rejected.length) process.exitCode = 1;
    output(checked);
    return true;
  }
  if (action === "pack-ticket") {
    operands(args, 5);
    const input = await loadManifest(manifest);
    const data = packTicket(await readJson(first) as Ticket, input, numeric(second));
    await writeFile(third, JSON.stringify(data) + "\n", { flag: "wx" });
    output({ indexDigest: data.indexDigest, attachments: data.files.length });
    return true;
  }
  if (action === "open-bundle") {
    operands(args, 3);
    const data = await readJson(manifest, 16 * 1024 * 1024 + 1) as Bundle;
    const checked = openBundle(data, first);
    if (!checked.ok) process.exitCode = 1;
    output(checked);
    return true;
  }
  if (action === "acknowledge") {
    operands(args, 3);
    const result = acknowledge(await readJson(manifest) as Ticket, await readJson(first) as Acknowledgment);
    if (!result.complete) process.exitCode = 1;
    output(result);
    return true;
  }
  return false;
}

async function main(args: string[]): Promise<void> {
  if (await operational(args)) return;
  const [action, manifest, target, extra] = args;
  if (!manifest || !["review", "shift", "issue", "reopen", "original"].includes(action)) {
    throw new Error("expected review/shift <manifest>, issue <manifest> <batch> <witness>, reopen/original <manifest> <witness>");
  }
  const required = action === "issue" ? 4 : action === "reopen" || action === "original" ? 3 : 2;
  if (args.length !== required) throw new Error("wrong number of arguments");
  const input = await loadManifest(manifest);
  if (action === "review" || action === "shift") {
    const result = review(input);
    console.log(JSON.stringify(action === "shift" ? shift(result) : result));
    return;
  }
  if (action === "issue") {
    const witness = issue(input, batchNumber(target));
    await saveWitness(extra, witness);
    console.log(JSON.stringify({ witness: extra, signature: witness.signature }));
    return;
  }
  const witness = await readWitness(target);
  if (action === "original") {
    const result = sourceLookup(input, witness);
    if (result.failures.length > 0) process.exitCode = 1;
    console.log(JSON.stringify(result));
  } else {
    const result = reopen(input, witness);
    if (!result.verified) process.exitCode = 1;
    console.log(JSON.stringify(result));
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
