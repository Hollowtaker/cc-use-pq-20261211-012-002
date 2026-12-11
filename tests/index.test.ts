import { test } from "node:test";
import assert from "node:assert/strict";
import { index, wrap } from "../src/capsule/layout.js";
import { decode, encode } from "../src/capsule/payload.js";
import { receive } from "../src/capsule/intake.js";
import { batch, capsule, recipe } from "./case.js";

test("directory entries reopen exact revision-specific payload locations", () => {
  const rows = recipe();
  const file = capsule("Kiln", 1523n, rows).bytes;
  const state = index(file);
  assert.equal(state.serial, 1523n);
  assert.equal(state.closed, true);
  assert.equal(state.entries.length, rows.length);
  assert.deepEqual(state.issues, []);
  assert.deepEqual(state.entries.map(entry => decode(entry, file.subarray(entry.offset, entry.offset + entry.size))), rows);
  assert.equal(state.entries[1].size, 16);
  assert.equal(state.entries[2].size, 20);
  assert.ok(state.entries.every(entry => entry.batch === batch));
});

test("bad middle payload does not shift offsets of later independent entries", () => {
  const rows = recipe();
  const good = capsule("Before", 700n, rows).bytes;
  const source = index(good);
  const damaged = Buffer.from(good);
  damaged[source.entries[1].offset + 4] ^= 0x80;
  const result = index(damaged);
  assert.equal(result.closed, false);
  assert.deepEqual(result.entries, [source.entries[0], ...source.entries.slice(2)]);
  assert.deepEqual(result.issues.map(row => row.code), ["entry-content", "footer"]);
  assert.equal(result.issues[0].location, source.entries[1].offset);
});

test("truncated directory is separated from complete directory with truncated body", () => {
  const file = capsule("Boundary", 700n, recipe()).bytes;
  const source = index(file);
  const directory = index(file.subarray(0, 50));
  assert.deepEqual(directory.entries, []);
  assert.equal(directory.issues[0].code, "directory-truncated");
  const boundary = source.entries[3].offset + 1;
  const body = index(file.subarray(0, boundary));
  assert.equal(body.entries.length, 3);
  assert.equal(body.issues.filter(x => x.code === "body-truncated").length, 2);
  assert.ok(body.issues.some(x => x.code === "footer"));
});

test("overlapping extents never independently qualify for intake", () => {
  const file = capsule("Overlap", 53n, recipe()).bytes;
  const before = index(file);
  const altered = Buffer.from(file);
  altered.writeUInt32BE(before.entries[0].offset + 1, 24 + 32 + 8);
  const result = index(altered);
  assert.equal(result.issues.filter(x => x.code === "entry-overlap").length, 2);
  assert.deepEqual(result.entries.map(x => x.offset), before.entries.slice(2).map(x => x.offset));
  assert.equal(result.closed, false);
});

test("invalid header and impossible extents fail boundedly", () => {
  const file = capsule("Invalid", 19n, recipe()).bytes;
  const wrongMagic = Buffer.from(file);
  wrongMagic[0] ^= 1;
  assert.throws(() => index(wrongMagic), /header/);
  assert.throws(() => index(file.subarray(0, 13)), /header/);
  const wrongSize = Buffer.from(file);
  wrongSize.writeUInt32BE(0xffffffff, 24 + 12);
  const partial = index(wrongSize);
  assert.equal(partial.entries.length, 4);
  assert.equal(partial.issues[0].code, "entry-invalid");
});

test("serial collisions are withheld while exact repeated copies are counted once", () => {
  const first = capsule("Original", 423n, recipe());
  const same = capsule("Repeated", 423n, recipe());
  const deduped = receive([first, same]);
  assert.equal(deduped.batches.get(batch)?.length, 5);
  assert.equal(deduped.reports[1].problem, "repeated copy");
  const different = capsule("Different", 423n, recipe().slice(0, 3));
  const stable = capsule("Stable", 443n, recipe(), 38);
  const conflict = receive([first, different, stable]);
  assert.equal(conflict.batches.has(batch), false);
  assert.equal(conflict.batches.get(38)?.length, 5);
  assert.equal(conflict.reports.filter(row => row.problem?.includes("serial")).length, 2);
});

test("valid container footer does not make invalid field payload legitimate", () => {
  const item = { ...encode(batch, 2, recipe()[0]), payload: Buffer.alloc(8) };
  const data = wrap(1n, [item]);
  assert.equal(index(data).closed, true);
  const received = receive([{ label: "Bad", bytes: data }]);
  assert.equal(received.batches.size, 0);
  assert.equal(received.reports[0].rejected[0].message, "short recipe");
});
