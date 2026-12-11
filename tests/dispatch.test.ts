import { test } from "node:test";
import assert from "node:assert/strict";
import { issue, reopen, review } from "../src/dispatch/witness.js";
import { sourceLookup } from "../src/dispatch/source.js";
import { shift } from "../src/quality/shift.js";
import { batch, capsule, recipe } from "./case.js";

test("complete capsule produces witness and exact original coordinates", () => {
  const input = [capsule("Original", 901n, recipe())];
  const data = issue(input, batch);
  assert.equal(data.facts.stages, 2);
  assert.equal(data.facts.amount, 60);
  assert.equal(data.facts.highest, 81);
  assert.equal(data.facts.family, 2);
  assert.deepEqual(reopen(input, data), { verified: true });
  const found = sourceLookup(input, data, "check");
  assert.equal(found.found.length, 1);
  assert.deepEqual(found.failures, []);
  assert.equal(Buffer.from(found.found[0].original, "base64").length, found.found[0].position.size);
  assert.equal(found.found[0].value.slot, "check");
});

test("truncated source remains visible but cannot authorize release by itself", () => {
  const orig = capsule("InProgress", 210n, recipe());
  const truncated = { ...orig, bytes: orig.bytes.subarray(0, orig.bytes.length - 11) };
  const outcome = review([truncated]);
  assert.equal(outcome.capsules[0].closed, false);
  assert.equal(outcome.capsules[0].issues.at(-1)?.code, "footer");
  assert.equal(outcome.batches[0].decision.state, "held");
  assert.match(outcome.batches[0].decision.reasons[0], /closed recipe/);
  assert.throws(() => issue([truncated], batch), /not cleared/);
});

test("only an actual inspection over both completed steps clears the batch", () => {
  const rows = recipe().map(row => row.slot === "check" ? { ...row, last: 1 } : row);
  const input = [capsule("Partial", 3n, rows)];
  const held = review(input);
  assert.equal(held.batches[0].decision.state, "held");
  assert.deepEqual(held.batches[0].decision.covered, [1]);
  const supplemental = capsule("Second", 4n, [{ slot: "check", result: "accept", first: 2, last: 2, measured: 88 }]);
  assert.equal(issue([...input, supplemental], batch).facts.highest, 88);
  const blocked = capsule("OverLimit", 12n, [{ slot: "check", result: "accept", first: 2, last: 2, measured: 92 }]);
  assert.throws(() => issue([...input, supplemental, blocked], batch), /not cleared/);
});

test("conflicting phase excludes the remaining sequence and preserves audit data", () => {
  const first = capsule("First", 10n, recipe());
  const other = capsule("Conflict", 13n, [
    { slot: "step", phase: 4, sequence: 1, start: 10, finish: 12, area: 1000, amount: 25 },
  ]);
  const outcome = review([first, other]);
  assert.equal(outcome.batches[0].trace.amount, 0);
  assert.deepEqual(outcome.batches[0].trace.observed.map(row => row.status), ["conflict", "out-of-order"]);
  assert.equal(outcome.batches[0].trace.observed[0].sources.length, 2);
  assert.equal(outcome.batches[0].decision.state, "held");
  assert.equal(shift(outcome).pending[0].earliestGap, 1);
});

test("changing closing amount cannot be masked by complete inspection", () => {
  const rows = recipe().map(row => row.slot === "close" ? { ...row, amount: 63 } : row);
  const result = review([capsule("Closing", 17n, rows)]);
  assert.equal(result.batches[0].trace.amount, 60);
  assert.equal(result.batches[0].decision.state, "held");
  assert.ok(result.batches[0].decision.reasons.includes("declared total differs from replay"));
});

test("supplemental entry for unrelated material cannot fill a batch gap", () => {
  const limited = capsule("Limited", 11n, recipe().filter(row => row.slot !== "check"));
  const other = capsule("Different", 12n, recipe(), 900);
  const result = review([limited, other]);
  assert.deepEqual(shift(result).accepted.map(x => x.batch), [900]);
  assert.deepEqual(shift(result).pending[0].missing, ["inspection"]);
  assert.deepEqual(shift(result).amountByFamily, [{ family: 2, units: 60 }]);
});

test("changed witness and changed material have different errors", () => {
  const input = [capsule("Original", 10n, recipe())];
  const witness = issue(input, batch);
  const modified = { ...witness, facts: { ...witness.facts, amount: 70 } };
  assert.match(reopen(input, modified).reason ?? "", /witness digest/);
  const modifiedFiles = [capsule("Original", 11n, recipe())];
  assert.match(reopen(modifiedFiles, witness).reason ?? "", /source missing or altered/);
  assert.ok(sourceLookup(modifiedFiles, witness).failures.every(item => item.reason === "changed"));
  assert.equal(sourceLookup([], witness).failures.length, 5);
});
