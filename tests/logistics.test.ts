import { test } from "node:test";
import assert from "node:assert/strict";
import { plan, parsePlan } from "../src/dispatch/plan.js";
import { acknowledge, checkHandover, handover, unresolvedOrders, type Acknowledgment } from "../src/dispatch/handover.js";
import { depot, readDepot, select } from "../src/capsule/depot.js";
import { changes } from "../src/quality/compare.js";
import { operatingReport, csvReport } from "../src/quality/report.js";
import { review } from "../src/dispatch/witness.js";
import { batch, capsule, recipe } from "./case.js";

function specification() {
  return parsePlan({
    destinations: [
      { name: "North", capacity: 90, perBatch: 70, families: [2] },
      { name: "Other", capacity: 100, perBatch: 100, families: [12] },
    ],
    orders: [
      { batch, destination: "North", priority: 3 },
      { batch: 81, destination: "North", priority: 2 },
      { batch: 82, destination: "Other", priority: 1 },
      { batch: 83, destination: "North", priority: 4 },
      { batch: 84, destination: "North", priority: 5 },
    ],
  });
}

function inputs() {
  return [
    capsule("First", 100n, recipe()),
    capsule("Second", 101n, recipe(), 81),
    capsule("Third", 102n, recipe(), 82),
    capsule("Fourth", 103n, recipe().filter(row => row.slot !== "check"), 83),
  ];
}

test("dispatch separates unresolved quality from unsupported family and exhausted capacity", () => {
  const scheduled = plan(review(inputs()), specification());
  assert.deepEqual(scheduled.assignments.map(row => [row.batch, row.state]), [
    [82, "unsupported"], [81, "ready"], [batch, "over-limit"], [83, "held"], [84, "missing"],
  ]);
  assert.deepEqual(scheduled.destinations, [
    { name: "North", assigned: 60, left: 30, batches: [81] },
    { name: "Other", assigned: 0, left: 100, batches: [] },
  ]);
  assert.equal(unresolvedOrders(scheduled).length, 4);
  assert.match(scheduled.assignments[3].reason, /inspection/);
  assert.equal(scheduled.assignments[4].family, null);
});

test("dispatch plan rejects ambiguous allocation settings", () => {
  const properties = specification();
  assert.throws(() => parsePlan({
    ...properties, destinations: [...properties.destinations, properties.destinations[0]],
  }), /destination/);
  assert.throws(() => parsePlan({
    ...properties, orders: [...properties.orders, { batch, destination: "Other", priority: 3 }],
  }), /repeated order/);
  assert.throws(() => parsePlan({
    ...properties, destinations: [{ name: "South", capacity: 6, perBatch: 7, families: [2] }],
  }), /destination/);
});

test("handover ticket reopens with exactly the authorized destination and material", () => {
  const materials = inputs();
  const allocation = plan(review(materials), specification());
  const ticket = handover(materials, allocation, "North", 80);
  assert.equal(ticket.units, 60);
  assert.deepEqual(ticket.batches.map(row => row.facts.batch), [81]);
  assert.deepEqual(checkHandover(ticket, "North", [materials[1]]), { site: "North", accepted: [81], rejected: [] });
  assert.throws(() => checkHandover(ticket, "Other", [materials[1]]), /scope or digest/);
  const missing = checkHandover(ticket, "North", [materials[0]]);
  assert.equal(missing.accepted.length, 0);
  assert.match(missing.rejected[0].reason, /source missing/);
  assert.throws(() => handover(materials, allocation, "Other", 90), /no eligible/);
});

test("changed amounts after planning are detected at handover", () => {
  const src = inputs();
  const proposed = plan(review(src), specification());
  const changed = recipe().map(row => row.slot === "step" && row.sequence === 1 ? { ...row, amount: 24 } :
    row.slot === "close" ? { ...row, amount: 59 } : row);
  const material = [src[0], capsule("Second", 104n, changed, 81), ...src.slice(2)];
  assert.equal(review(material).batches.find(row => row.trace.number === 81)?.decision.state, "accepted");
  assert.throws(() => handover(material, proposed, "North", 90), /material differs/);
});

test("acknowledgment dedupes exact repeats and holds competing claims", () => {
  const src = inputs();
  const ticket = handover(src, plan(review(src), specification()), "North", 10);
  const signature = ticket.batches[0].signature;
  const line = { batch: 81, units: 60, witness: signature };
  const accepted: Acknowledgment = {
    version: "coating-ack/1", ticket: ticket.digest, site: "North", receivedAt: 12, boxes: [line, line],
  };
  const receipt = acknowledge(ticket, accepted);
  assert.equal(receipt.complete, true);
  assert.deepEqual(receipt.confirmed, [81]);
  assert.equal(receipt.acknowledgedUnits, 60);
  const conflict = acknowledge(ticket, { ...accepted, boxes: [
    line, { ...line, units: 58 }, { ...line, batch: 82 },
  ] });
  assert.equal(conflict.complete, false);
  assert.deepEqual(conflict.confirmed, []);
  assert.deepEqual(conflict.conflicting, [81]);
  assert.deepEqual(conflict.unexpected, [82]);
  assert.equal(conflict.acknowledgedUnits, 0);
  assert.deepEqual(acknowledge(ticket, { ...accepted, boxes: [] }).missing, [81]);
  assert.throws(() => acknowledge(ticket, { ...accepted, receivedAt: 9 }), /does not match/);
});

test("inventory cutoffs prevent a late inspection changing the earlier shift report", () => {
  const permitted = capsule("Base", 17n, recipe().filter(row => row.slot !== "check"));
  const later = capsule("Verify", 18n, [{ slot: "check", first: 1, last: 2, result: "accept", measured: 88 }]);
  const listing = depot("WestWing", 50, 20, [
    { capsule: permitted, arrived: 22 }, { capsule: later, arrived: 45 },
  ]);
  const start = select(listing, [permitted, later], 40);
  assert.deepEqual(start.eligible.map(x => x.label), ["Base"]);
  assert.deepEqual(start.late, ["Verify"]);
  assert.equal(review(start.eligible).batches[0].decision.state, "held");
  const complete = select(listing, [permitted, later], 45);
  assert.deepEqual(complete.eligible.map(x => x.label), ["Base", "Verify"]);
  assert.equal(review(complete.eligible).batches[0].decision.state, "accepted");
  assert.throws(() => select(listing, [permitted, later], 51), /cutoff/);
  assert.throws(() => readDepot({
    ...listing, receipts: [...listing.receipts, listing.receipts[0]],
  }), /duplicate/);
});

test("inventory distinguishes missing, altered, and unexpected physical sources", () => {
  const src = inputs();
  const listing = depot("Room", 50, 10, src.map(capsule => ({ capsule, arrived: 12 })));
  const truncated = { ...src[2], bytes: src[2].bytes.subarray(0, -2) };
  const different = Buffer.from(src[1].bytes);
  different[different.length - 1] ^= 8;
  const additional = capsule("Other", 450n, recipe(), 97);
  const checked = select(listing, [src[0], { ...src[1], bytes: different }, truncated, additional], 50);
  assert.deepEqual(checked.absent, ["Fourth"]);
  assert.deepEqual(checked.unlisted, ["Other"]);
  assert.deepEqual(checked.changed, [
    { label: "Second", reason: "digest differs" },
    { label: "Third", reason: "size differs" },
  ]);
  assert.deepEqual(checked.eligible.map(x => x.label), ["First"]);
});

test("comparisons report a changed stage even when batch material total is unchanged", () => {
  const before = [capsule("Original", 28n, recipe())];
  const after = [capsule("Replacement", 29n, recipe().map(row =>
    row.slot === "step" && row.sequence === 1 ? { ...row, finish: 11, area: 650 } : row))];
  assert.deepEqual(changes(review(before), review(after)), [
    { batch, previous: "accepted", current: "accepted", previousAmount: 60, currentAmount: 60,
      phases: [{ sequence: 1, state: "changed", previous: 25, current: 25 }], newReasons: [], resolvedReasons: [] },
  ]);
  assert.deepEqual(changes(review(before), review(before)), []);
  const removed = changes(review(before), review([]))[0];
  assert.equal(removed.current, "missing");
  assert.equal(removed.phases.length, 2);
});

test("operating report excludes completed stages ending at the start boundary", () => {
  const after = review(inputs());
  const report = operatingReport(after, 12, 15, 2);
  assert.equal(report.phases, 1);
  assert.equal(report.batches, 4);
  assert.equal(report.material, 140);
  assert.equal(report.appliedArea, 3200);
  assert.ok(report.rows.every(row => row.phase === 6));
  assert.equal(report.rows.find(row => row.batch === 83)?.inspection, "unconfirmed");
  const csv = csvReport(report, 2048);
  assert.equal(csv.trim().split("\n").length, 5);
  assert.match(csv, /83,2,6,2,800,12,19,35,unconfirmed/);
  assert.throws(() => csvReport(report, 80), /output limit/);
  assert.throws(() => operatingReport(after, 12, 15, 2, 2), /too many/);
});
