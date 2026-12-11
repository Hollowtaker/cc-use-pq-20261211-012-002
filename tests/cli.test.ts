import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { batch, capsule, recipe } from "./case.js";

const exec = promisify(execFile);
async function workspace(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), "coating-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = (file: string) => join(folder, file);
  const original = capsule("Sample", 31n, recipe());
  await writeFile(path("sample.bin"), original.bytes);
  const manifest = path("capsules.json");
  await writeFile(manifest, JSON.stringify({ capsules: [{ label: "Sample", file: "sample.bin" }] }));
  const run = (...args: string[]) => exec(process.execPath, ["dist/src/cli.js", ...args]);
  return { original, path, manifest, run };
}

test("CLI reports held capsule and publishes no witness for that batch", async t => {
  const { run, manifest, original, path } = await workspace(t);
  await writeFile(path("sample.bin"), original.bytes.subarray(0, original.bytes.length - 12));
  const report = JSON.parse((await run("review", manifest)).stdout);
  assert.equal(report.batches[0].decision.state, "held");
  assert.equal(report.capsules[0].issues.at(-1).code, "footer");
  await assert.rejects(run("issue", manifest, String(batch), path("release.json")), /not cleared/);
  await assert.rejects(readFile(path("release.json")), /ENOENT/);
});

test("CLI can issue, reopen, trace, and refuse to overwrite a witness", async t => {
  const { run, manifest, path } = await workspace(t);
  const file = path("release.json");
  const receipt = JSON.parse((await run("issue", manifest, String(batch), file)).stdout);
  assert.match(receipt.signature, /^[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse((await run("reopen", manifest, file)).stdout), { verified: true });
  const lookup = JSON.parse((await run("original", manifest, file)).stdout);
  assert.equal(lookup.batch, batch);
  assert.equal(lookup.found.length, 5);
  assert.equal(lookup.failures.length, 0);
  await assert.rejects(run("issue", manifest, String(batch), file), /EEXIST/);
  const unchanged = JSON.parse(await readFile(file, "utf8"));
  assert.equal(unchanged.signature, receipt.signature);
});

test("CLI blocks file references outside the local manifest path", async t => {
  const { manifest, run, path, original } = await workspace(t);
  const outside = await mkdtemp(join(tmpdir(), "coating-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "sample.bin"), original.bytes);
  await symlink(join(outside, "sample.bin"), path("elsewhere.bin"));
  await writeFile(manifest, JSON.stringify({ capsules: [{ label: "Elsewhere", file: "elsewhere.bin" }] }));
  await assert.rejects(run("review", manifest), /leaves manifest folder/);
  await writeFile(manifest, JSON.stringify({ capsules: [{ label: "Elsewhere", file: join(outside, "sample.bin") }] }));
  await assert.rejects(run("review", manifest), /invalid capsule location/);
});

test("CLI inventory holds a capsule until its registered arrival", async t => {
  const { manifest, run, path } = await workspace(t);
  const entered = (await run("inventory", manifest, "South", "300", "100", "180")).stdout;
  const file = path("depot.json");
  await writeFile(file, entered);
  const pending = JSON.parse((await run("as-of", manifest, file, "179")).stdout);
  assert.deepEqual(pending.late, ["Sample"]);
  assert.deepEqual(pending.shift.accepted, []);
  const accepted = JSON.parse((await run("as-of", manifest, file, "180")).stdout);
  assert.deepEqual(accepted.eligible, ["Sample"]);
  assert.equal(accepted.shift.accepted[0].amount, 60);
  await assert.rejects(run("as-of", manifest, file, "301"), /cutoff/);
});

test("CLI runs destination handover and then checks a matching acknowledgment", async t => {
  const { manifest, run, path } = await workspace(t);
  const allocation = path("plan.json");
  await writeFile(allocation, JSON.stringify({
    destinations: [{ name: "Room", families: [2], capacity: 70, perBatch: 70 }],
    orders: [{ batch, destination: "Room", priority: 1 }],
  }));
  const plan = JSON.parse((await run("plan", manifest, allocation)).stdout);
  assert.equal(plan.assignments[0].state, "ready");
  const issued = path("ticket.json");
  const receipt = JSON.parse((await run("handover", manifest, allocation, "Room", "200", issued)).stdout);
  assert.equal(receipt.units, 60);
  const content = JSON.parse(await readFile(issued, "utf8"));
  assert.equal(content.digest, receipt.digest);
  const remote = JSON.parse((await run("check-ticket", manifest, issued, "Room")).stdout);
  assert.deepEqual(remote.accepted, [batch]);
  await assert.rejects(run("check-ticket", manifest, issued, "Different"), /scope or digest/);
  const ack = path("ack.json");
  await writeFile(ack, JSON.stringify({
    version: "coating-ack/1", ticket: content.digest, site: "Room", receivedAt: 205,
    boxes: [{ batch, units: 60, witness: content.batches[0].signature }],
  }));
  const accepted = JSON.parse((await run("acknowledge", issued, ack)).stdout);
  assert.equal(accepted.complete, true);
  assert.equal(accepted.acknowledgedUnits, 60);
});

test("CLI reconcile recovers a damaged head directory from the tail backup", async t => {
  const { run, manifest, path } = await workspace(t);
  const { wrap } = await import("../src/capsule/layout.js");
  const { encode } = await import("../src/capsule/payload.js");
  const backed = wrap(31n, recipe().map((row, i) => encode(batch, i % 2 ? 1 : 2, row)), { backup: true });
  const damaged = Buffer.from(backed);
  damaged[24 + 32] = 99;
  await writeFile(path("sample.bin"), damaged);
  const result = JSON.parse((await run("reconcile", manifest)).stdout);
  const capsuleReport = result.capsules[0];
  assert.equal(capsuleReport.backup.status, "verified");
  assert.ok(capsuleReport.recovered.some((row: { disposition: string }) => row.disposition === "recovered"));
  assert.equal(capsuleReport.batches[0].state, "accepted");
});
