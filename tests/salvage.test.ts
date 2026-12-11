import { test } from "node:test";
import assert from "node:assert/strict";
import { index, readBackup, wrap, writeBackup, type Entry } from "../src/capsule/layout.js";
import { encode } from "../src/capsule/payload.js";
import { reconcile, reconcileCapsule, type SalvageReport } from "../src/capsule/salvage.js";
import { batch, capsule, recipe as sampleRecipe } from "./case.js";
import type { Capsule } from "../src/capsule/intake.js";

const headerSize = 24;
const rowSize = 32;
const trailerSize = 16;
const backupHeadSize = 8;

function backedCapsule(label: string, serial: bigint, rows = sampleRecipe(), id = batch): Capsule {
  return { label, bytes: wrap(serial, rows.map((row, i) => encode(id, i % 2 ? 1 : 2, row)), { backup: true }) };
}

function damageHeadRow(bytes: Buffer, row: number): Buffer {
  const damaged = Buffer.from(bytes);
  // An unknown slot code makes this head-directory row invalid while the body
  // bytes and the tail backup directory remain untouched.
  damaged[headerSize + row * rowSize] = 99;
  return damaged;
}

function rebuildBackup(bytes: Buffer, rows: Entry[]): Buffer {
  const bodyEnd = bytes.readUInt32BE(16);
  const backupAt = bodyEnd + trailerSize;
  const rebuilt = writeBackup(rows);
  return Buffer.concat([bytes.subarray(0, backupAt), rebuilt]);
}

function findRow(report: SalvageReport, slot: string, batchNumber: number) {
  const row = [...report.recovered, ...report.pending]
    .find(item => item.slot === slot && item.batch === batchNumber);
  assert.ok(row, "expected salvage row for " + slot);
  return row;
}

test("wrap emits a checksummed backup block that readBackup verifies", () => {
  const file = backedCapsule("Backed", 71n).bytes;
  const bodyEnd = file.readUInt32BE(16);
  const backup = readBackup(file, bodyEnd);
  assert.equal(backup.status, "verified");
  assert.equal(backup.count, 5);
  assert.equal(backup.location, bodyEnd + trailerSize);
  assert.equal(index(file).closed, true);
  // Classic capsules without a backup block report absence, not an error.
  const classic = capsule("Classic", 72n, sampleRecipe()).bytes;
  assert.equal(readBackup(classic, classic.readUInt32BE(16)).status, "absent");
});

test("a damaged head row is recovered from the backup and still clears the batch", () => {
  const original = backedCapsule("Salvage", 81n);
  const source = index(original.bytes);
  const damaged = { label: original.label, bytes: damageHeadRow(original.bytes, 1) };
  const headOnly = index(damaged.bytes);
  assert.equal(headOnly.entries.length, 4);
  assert.ok(headOnly.issues.some(issue => issue.code === "entry-invalid"));
  const report = reconcileCapsule(damaged);
  assert.equal(report.backup.status, "verified");
  assert.equal(report.conflicts.length, 0);
  const step = findRow(report, "step", batch);
  assert.equal(step.disposition, "recovered");
  assert.deepEqual(step.sources, ["backup"]);
  assert.ok(step.backup);
  assert.equal(findRow(report, "recipe", batch).disposition, "confirmed");
  const outcome = report.batches.find(row => row.batch === batch)!;
  assert.equal(outcome.state, "accepted");
  assert.deepEqual(outcome.covered, [1, 2]);
  // Recovered coordinates point at the exact original body extent.
  const originalStep = source.entries.find(entry => entry.slot === "step")!;
  assert.deepEqual(step.backup, { offset: originalStep.offset, size: originalStep.size });
});

test("identical entries in both directories are confirmed rather than duplicated", () => {
  const file = backedCapsule("Twin", 82n);
  const report = reconcileCapsule(file);
  assert.ok(report.recovered.every(row => row.disposition === "confirmed"));
  assert.equal(report.recovered.length, 5);
  assert.deepEqual([...new Set(report.recovered.map(row => row.sources.join("+")))], ["primary+backup"]);
  assert.equal(report.pending.length, 0);
});

test("a backup inspection covering only old stages is marked stale and cannot clear new work", () => {
  // The body holds both the current inspection (stages 1-2) and an older one
  // (stage 1 only). The backup names the old inspection; the head row for the
  // new inspection is damaged, so the stale copy is the only surviving check.
  const rows = sampleRecipe();
  const oldCheck = { slot: "check" as const, first: 1, last: 1, measured: 77, result: "accept" as const };
  const original: Capsule = {
    label: "Stale",
    bytes: wrap(83n, [
      ...rows.map((row, i) => encode(batch, i % 2 ? 1 : 2, row)),
      encode(batch, 2, oldCheck),
    ], { backup: true }),
  };
  const entries = index(original.bytes).entries;
  const checkRow = entries.findIndex(entry => entry.slot === "check" && entry.batch === batch);
  const archived = entries.at(-1)!;
  // The backup belongs to the earlier flush: it names every record except the
  // new inspection, and carries the older generation inspection instead.
  const stale = entries.filter((_, i) => i !== checkRow).map(entry =>
    entry === archived
      ? archived
      : entry);
  const rebuilt = rebuildBackup(original.bytes, stale);
  const damaged = { label: "Stale", bytes: damageHeadRow(rebuilt, checkRow) };
  const report = reconcileCapsule(damaged);
  const check = findRow(report, "check", batch);
  assert.equal(check.disposition, "stale");
  assert.ok(check.sources.includes("backup"));
  const outcome = report.batches.find(row => row.batch === batch)!;
  assert.equal(outcome.state, "held");
  assert.deepEqual(outcome.covered, [1]);
  assert.ok(outcome.reasons.some(reason => reason.includes("cover all stages")));
});

test("a tampered backup block is rejected while primary entries remain usable", () => {
  const original = backedCapsule("Tampered", 84n);
  const bodyEnd = original.bytes.readUInt32BE(16);
  const damaged = Buffer.from(original.bytes);
  damaged[bodyEnd + trailerSize + backupHeadSize] ^= 0x01;
  const backup = readBackup(damaged, bodyEnd);
  assert.equal(backup.status, "digest-mismatch");
  const report = reconcileCapsule({ label: "Tampered", bytes: damaged });
  assert.equal(report.backup.status, "digest-mismatch");
  assert.ok(report.recovered.every(row => row.disposition === "confirmed" || row.disposition === "primary-only"));
  assert.equal(report.batches.find(row => row.batch === batch)!.state, "accepted");
});

test("a truncated backup block is reported without poisoning reconciliation", () => {
  const original = backedCapsule("Cut", 85n);
  const cut = original.bytes.subarray(0, original.bytes.length - 20);
  const bodyEnd = cut.readUInt32BE(16);
  assert.equal(readBackup(cut, bodyEnd).status, "truncated");
  const report = reconcileCapsule({ label: "Cut", bytes: cut });
  assert.equal(report.backup.status, "truncated");
  assert.equal(report.pending.length, 0);
});

test("competing directories for the same record create a physical-range conflict", () => {
  // The body carries two valid revisions of the recipe at different extents.
  // The head directory points recipe at the current revision while the backup
  // still points the same recipe slot at the older revision: neither copy may
  // be admitted until the conflict is resolved.
  const payloadRows = sampleRecipe();
  const oldRecipe = { ...payloadRows[0], limit: 80 };
  const original: Capsule = {
    label: "Clash",
    bytes: wrap(86n, [
      encode(batch, 2, oldRecipe),
      ...payloadRows.map((row, i) => encode(batch, i % 2 ? 1 : 2, row)),
    ], { backup: true }),
  };
  const entries = index(original.bytes).entries;
  const recipeRows = entries.filter(entry => entry.slot === "recipe");
  assert.equal(recipeRows.length, 2);
  const archived = recipeRows[0];
  const current = recipeRows[1];
  const recipeRow = entries.indexOf(current);
  const competing = entries.map((entry, i) => i === recipeRow
    ? { ...entry, offset: archived.offset, size: archived.size, fingerprint: archived.fingerprint }
    : entry);
  const rebuilt = rebuildBackup(original.bytes, competing);
  const report = reconcileCapsule({ label: "Clash", bytes: rebuilt });
  const conflict = report.conflicts.find(range => range.kind === "directory-conflict")!;
  assert.ok(conflict);
  assert.equal(conflict.slot, "recipe");
  const expectedExtents = [archived, current].map(entry => ({ offset: entry.offset, size: entry.size }));
  assert.deepEqual(conflict.extents.sort((a, b) => a.offset - b.offset), expectedExtents.sort((a, b) => a.offset - b.offset));
  assert.equal(conflict.physicalStart, Math.min(...conflict.extents.map(extent => extent.offset)));
  assert.equal(conflict.physicalEnd, Math.max(...conflict.extents.map(extent => extent.offset + extent.size)));
  const recipe = findRow(report, "recipe", batch);
  assert.equal(recipe.disposition, "directory-conflict");
  assert.deepEqual(recipe.sources.sort(), ["backup", "primary"]);
  assert.equal(report.batches.find(row => row.batch === batch)!.state, "held");
});

test("overlapping extents are isolated with their shared physical range", () => {
  const original = backedCapsule("Overlap", 87n);
  const entries = index(original.bytes).entries;
  const target = entries.findIndex(entry => entry.slot === "close")!;
  const close = entries[target];
  const previous = entries[target - 1];
  const shifted = entries.map((entry, i) => i === target
    ? { ...entry, offset: previous.offset + previous.size - 4 }
    : entry);
  const rebuilt = rebuildBackup(original.bytes, shifted);
  // Make the head row invalid so only the overlapping backup copy survives.
  const damaged = damageHeadRow(rebuilt, target);
  const report = reconcileCapsule({ label: "Overlap", bytes: damaged });
  const overlaps = report.conflicts.filter(range => range.kind === "extent-overlap");
  // Both claims over the shared bytes are isolated, neither is admitted.
  assert.equal(overlaps.length, 2);
  assert.deepEqual(overlaps.map(range => range.slot).sort(), ["check", "close"]);
  for (const overlap of overlaps) {
    assert.equal(overlap.physicalStart, previous.offset);
    assert.equal(overlap.physicalEnd, previous.offset + previous.size - 4 + close.size);
  }
  assert.equal(findRow(report, "close", batch).disposition, "extent-overlap");
  assert.equal(findRow(report, "check", batch).disposition, "extent-overlap");
});

test("damage to one batch never blocks an unrelated batch in the same capsule", () => {
  const rowsA = sampleRecipe();
  const rowsB = sampleRecipe().map(row => row.slot === "check"
    ? { ...row, measured: 70 } : row);
  const pieces = [
    ...rowsA.map((row, i) => encode(batch, i % 2 ? 1 : 2, row)),
    ...rowsB.map((row, i) => encode(909, i % 2 ? 1 : 2, row)),
  ];
  const original: Capsule = { label: "Shared", bytes: wrap(91n, pieces, { backup: true }) };
  const entries = index(original.bytes).entries;
  const checkA = entries.findIndex(entry => entry.slot === "check" && entry.batch === batch);
  const damaged = { label: "Shared", bytes: damageHeadRow(original.bytes, checkA) };
  const report = reconcileCapsule(damaged);
  const recoveredA = findRow(report, "check", batch);
  assert.equal(recoveredA.disposition, "recovered");
  const outcomes = new Map(report.batches.map(row => [row.batch, row.state]));
  assert.equal(outcomes.get(batch), "accepted");
  assert.equal(outcomes.get(909), "accepted");
  assert.equal(report.conflicts.length, 0);
});

test("reconcile handles thousand-entry overlapping directories within the five second budget", () => {
  // Two directories of roughly a thousand entries each with heavy overlap:
  // 550 records are shared, while the head alone and the backup alone each
  // carry hundreds of rows. Each directory may hold up to 4096 rows.
  const shared = 550;
  const headOnly = 400;
  const backupOnly = 400;
  const total = shared + headOnly + backupOnly;
  const pieces = [];
  for (let n = 0; n < total; n++) {
    pieces.push(encode(n + 1, 2, {
      slot: "check", first: 1, last: 1, measured: 50 + (n % 20), result: "accept",
    }));
  }
  const file = wrap(9001n, pieces, { backup: true });
  const all = index(file).entries;
  const headRows: Entry[] = [];
  const backupRows: Entry[] = [];
  for (let n = 0; n < all.length; n++) {
    if (n < shared + headOnly) headRows.push(all[n]);
    if (n < shared || n >= shared + headOnly) backupRows.push(all[n]);
  }
  assert.ok(headRows.length >= 900 && backupRows.length >= 900);
  const bodyEnd = file.readUInt32BE(16);
  const backupAt = bodyEnd + trailerSize;
  const bytes = Buffer.concat([file.subarray(0, backupAt), writeBackup(backupRows)]);
  // Damage head-only rows (they vanish from the primary index) and half of the
  // shared head rows, whose backup copies must then be recovered.
  for (let n = shared; n < shared + headOnly; n++) {
    bytes[headerSize + n * rowSize] = 99;
  }
  for (let n = 0; n < shared; n += 2) {
    bytes[headerSize + n * rowSize] = 99;
  }
  const started = Date.now();
  const report = reconcileCapsule({ label: "Bulk", bytes });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, "reconciliation took " + elapsed + "ms");
  assert.equal(report.recovered.length + report.pending.length, shared + backupOnly);
  assert.ok(report.recovered.some(row => row.disposition === "confirmed"));
  assert.ok(report.recovered.some(row => row.disposition === "recovered"));
  assert.equal(report.conflicts.length, 0);
  const rerun = Date.now();
  reconcile([{ label: "Bulk", bytes }]);
  assert.ok(Date.now() - rerun < 5000);
});

test("reconcile output stays self-contained per capsule across a manifest set", () => {
  const good = backedCapsule("Good", 92n, sampleRecipe(), batch);
  const broken = backedCapsule("Broken", 93n, sampleRecipe(), 411);
  broken.bytes = damageHeadRow(broken.bytes, 0);
  const reports = reconcile([good, broken]);
  assert.deepEqual(reports.map(report => report.label), ["Broken", "Good"]);
  assert.equal(reports[0].recovered.some(row => row.disposition === "recovered"), true);
  assert.equal(reports[1].recovered.every(row => row.disposition === "confirmed"), true);
});
