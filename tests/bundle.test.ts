import { test } from "node:test";
import assert from "node:assert/strict";
import { handover } from "../src/dispatch/handover.js";
import { openBundle, packTicket } from "../src/dispatch/compact.js";
import { parsePlan, plan } from "../src/dispatch/plan.js";
import { review } from "../src/dispatch/witness.js";
import { batch, capsule, recipe } from "./case.js";

function allocation() {
  const first = capsule("Included", 93n, recipe());
  const second = capsule("Other", 97n, recipe(), 70);
  const material = [first, second];
  const settings = parsePlan({
    destinations: [{ name: "West", families: [2], capacity: 90, perBatch: 90 }],
    orders: [{ batch, destination: "West", priority: 1 }],
  });
  const proposed = plan(review(material), settings);
  return { material, ticket: handover(material, proposed, "West", 130) };
}

test("bundle includes only cited originals and survives opening off-site", () => {
  const { material, ticket } = allocation();
  const bundle = packTicket(ticket, material, 64 * 1024);
  assert.deepEqual(bundle.files.map(file => file.name), ["Included"]);
  assert.equal(bundle.files[0].size, material[0].bytes.length);
  assert.deepEqual(openBundle(structuredClone(bundle), "West"), {
    ready: [batch], unavailable: [], damaged: [], invalidBatches: [], ok: true,
  });
  assert.match(openBundle(bundle, "Incorrect").reason ?? "", /destination/);
  assert.throws(() => packTicket(ticket, material, 512), /cap/);
  assert.throws(() => packTicket(ticket, material.slice(1), 64 * 1024), /missing/);
});

test("missing and independently damaged attachments are reported by original label", () => {
  const { material, ticket } = allocation();
  const bundle = packTicket(ticket, material, 64 * 1024);
  const missing = openBundle({ ...bundle, files: [] }, "West");
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.unavailable, ["Included"]);
  assert.deepEqual(missing.damaged, []);
  const changed = openBundle({
    ...bundle,
    files: [{ ...bundle.files[0], content: "A".repeat(bundle.files[0].content.length) }],
  }, "West");
  assert.equal(changed.ok, false);
  assert.deepEqual(changed.unavailable, []);
  assert.deepEqual(changed.damaged, ["Included"]);
});

test("unexpected or repeated attachments cannot be accepted as part of a ticket", () => {
  const { material, ticket } = allocation();
  const bundle = packTicket(ticket, material, 64 * 1024);
  const duplicated = { ...bundle, files: [bundle.files[0], bundle.files[0]] };
  assert.match(openBundle(duplicated, "West").reason ?? "", /directory/);
  const hidden = { ...bundle, files: [...bundle.files, { ...bundle.files[0], name: "Other" }] };
  assert.match(openBundle(hidden, "West").reason ?? "", /directory/);
  const invalidIndex = { ...bundle, indexDigest: "0".repeat(64) };
  assert.match(openBundle(invalidIndex, "West").reason ?? "", /index digest/);
});

test("source digest and planned membership survive decimal serial values above normal integer range", () => {
  const original = capsule("Large", 9007199254740995n, recipe());
  const sources = [original];
  const allocation = plan(review(sources), parsePlan({
    destinations: [{ name: "Pickup", families: [2], capacity: 90, perBatch: 65 }],
    orders: [{ batch, destination: "Pickup", priority: 1 }],
  }));
  const ticket = handover(sources, allocation, "Pickup", 3);
  const bundle = packTicket(ticket, sources, 40_000);
  assert.equal(bundle.ticket.batches[0].facts.evidence[0].serial, "9007199254740995");
  assert.equal(openBundle(JSON.parse(JSON.stringify(bundle)), "Pickup").ok, true);
});

test("phase report separates missing inspection coverage from a phase conflict", async () => {
  const audit = (await import("../src/quality/exceptions.js")).exceptions;
  const incomplete = capsule("NeedsInspection", 220n, recipe().filter(row => row.slot !== "check"));
  const incompleteReport = audit(review([incomplete]));
  assert.deepEqual(incompleteReport[0].missingInspection, [[1, 2]]);
  assert.deepEqual(incompleteReport[0].completed, [1, 2]);
  assert.equal(incompleteReport[0].state, "awaiting-inspection");
  const first = capsule("First", 221n, recipe());
  const conflict = capsule("Conflict", 222n, [
    { slot: "step", phase: 6, sequence: 2, start: 15, finish: 17, area: 688, amount: 35 },
  ]);
  const blocked = audit(review([first, conflict]));
  assert.deepEqual(blocked[0].completed, [1, 1]);
  assert.equal(blocked[0].state, "partially-replayed");
  assert.deepEqual(blocked[0].byRecord.map(row => [row.label, row.kind, row.trace]), [
    ["Conflict", "conflict", [2]], ["First", "conflict", [2]],
  ]);
  assert.deepEqual(audit(review([first])), []);
});
