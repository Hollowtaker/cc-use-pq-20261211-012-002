import { hash, index, readBackup, type BackupBlock, type BackupStatus, type Entry, type Issue, type Slot } from "./layout.js";
import { decode, type Payload } from "./payload.js";
import type { Capsule, Item, Locator } from "./intake.js";
import { replay } from "../quality/replay.js";
import { evaluate } from "../quality/inspection.js";

export type DirectoryKind = "primary" | "backup";
export type EntryDisposition =
  | "recovered"
  | "confirmed"
  | "primary-only"
  | "stale"
  | "directory-conflict"
  | "extent-overlap"
  | "content-bad";

export interface Extent {
  offset: number;
  size: number;
}
export interface SalvageRow {
  slot: Slot;
  edition: number;
  batch: number;
  sources: DirectoryKind[];
  disposition: EntryDisposition;
  primary?: Extent;
  backup?: Extent;
  conflictExtents: Extent[];
  fingerprint: string;
  directoryLocation: number[];
}
export interface ConflictRange {
  kind: "directory-conflict" | "extent-overlap";
  batch: number;
  slot: Slot;
  extents: Extent[];
  physicalStart: number;
  physicalEnd: number;
}
export interface SalvageReport {
  label: string;
  serial?: string;
  digest?: string;
  closed: boolean;
  backup: { status: BackupStatus; location: number; count: number };
  primaryIssues: Issue[];
  recovered: SalvageRow[];
  pending: SalvageRow[];
  conflicts: ConflictRange[];
  batches: { batch: number; state: "accepted" | "held"; covered: number[]; reasons: string[] }[];
}

interface Admitted {
  row: SalvageRow;
  item: Item;
}

interface Candidate {
  kind: DirectoryKind;
  entry: Entry;
  directoryLocation: number;
}

const headerSize = 24;
const rowSize = 32;

function key(entry: Entry): string {
  return [entry.slot, entry.edition, entry.batch, entry.offset, entry.size].join(":");
}

function extentKey(extent: Extent): string {
  return extent.offset + ":" + extent.size;
}

function digestAt(bytes: Buffer, extent: Extent): string {
  return hash(bytes.subarray(extent.offset, extent.offset + extent.size)).subarray(0, 16).toString("hex");
}

function overlaps(a: Extent, b: Extent): boolean {
  return a.offset < b.offset + b.size && b.offset < a.offset + a.size;
}

/**
 * Structural identity of a record: which logical position it occupies,
 * independent of the content stored there or where either directory placed it.
 * Two directory rows occupying the same position but disagreeing in content or
 * extent are a directory conflict. Records that cannot be decoded fall back to
 * their coordinates so they never silently merge with a decodable record.
 */
function logicalIdentity(bytes: Buffer, entry: Entry): string {
  if (entry.offset + entry.size <= bytes.length &&
      hash(bytes.subarray(entry.offset, entry.offset + entry.size)).subarray(0, 16).toString("hex") === entry.fingerprint) {
    try {
      const value = decode(entry, bytes.subarray(entry.offset, entry.offset + entry.size));
      switch (value.slot) {
        case "recipe": return [entry.batch, "recipe"].join(":");
        case "step": return [entry.batch, "step", value.sequence].join(":");
        case "check": return [entry.batch, "check", value.first, value.last, value.measured, value.result].join(":");
        case "close": return [entry.batch, "close"].join(":");
      }
    } catch {
      // fall through to coordinate identity
    }
  }
  return entry.batch + ":unverified:" + entry.offset + ":" + entry.size;
}

/**
 * Reconciles the head directory against the tail backup for one capsule.
 *
 * Rows are identified by their directory coordinates (slot, edition, batch,
 * offset, size). An identical coordinate appearing in both directories with a
 * payload digest matching the bytes is confirmed. A row surviving only in the
 * backup proves the head directory was damaged and is recovered, while a row
 * whose digest no longer matches the body stays pending. Competing rows for the
 * same logical record (same slot and batch, different extents or fingerprints)
 * are directory conflicts; neither side is admitted. Every verdict carries the
 * physical byte ranges so a technician can inspect the disputed region.
 */
export function reconcileCapsule(capsule: Capsule): SalvageReport {
  const bytes = capsule.bytes;
  const indexed = index(bytes);
  const backup: BackupBlock = readBackupSafe(bytes);
  const report: SalvageReport = {
    label: capsule.label,
    serial: indexed.serial.toString(),
    digest: indexed.material,
    closed: indexed.closed,
    backup: { status: backup.status, location: backup.location, count: backup.count },
    primaryIssues: indexed.issues,
    recovered: [],
    pending: [],
    conflicts: [],
    batches: [],
  };

  const primary: Candidate[] = indexed.entries.map(entry => ({
    kind: "primary", entry, directoryLocation: headerSize,
  }));
  const backupRows: Candidate[] = backup.status === "verified"
    ? backup.entries.map((entry, row) => ({
        kind: "backup", entry, directoryLocation: backup.location + 8 + row * rowSize,
      }))
    : [];

  const rows = reconcileCandidates(bytes, primary, backupRows, report);
  const backupVerified = backup.status === "verified";
  const admitted: Admitted[] = [];
  for (const row of rows) {
    if (row.disposition === "directory-conflict" || row.disposition === "extent-overlap" ||
        row.disposition === "content-bad" || row.disposition === "stale") {
      report.pending.push(row);
      continue;
    }
    const chosen = row.sources.includes("primary") && row.primary ? row.primary :
      (row.backup ?? row.primary!);
    if (!chosen || chosen.offset + chosen.size > bytes.length) {
      report.pending.push({ ...row, disposition: "content-bad" });
      continue;
    }
    // Closure is established per entry, not per capsule. A verified CTOK footer
    // authenticates every head-directory row; a checksummed backup directory
    // authenticates only the rows it names. A head-only row from a capsule whose
    // footer failed is never silently promoted to closed evidence.
    const fromClosedPrimary = indexed.closed && row.sources.includes("primary");
    const fromVerifiedBackup = backupVerified && row.sources.includes("backup");
    const closed = fromClosedPrimary || fromVerifiedBackup;
    const payload = bytes.subarray(chosen.offset, chosen.offset + chosen.size);
    try {
      const value = decode({
        slot: row.slot, edition: row.edition, batch: row.batch,
        offset: chosen.offset, size: chosen.size, fingerprint: row.fingerprint,
      }, payload);
      const item: Item = {
        batch: row.batch, value, closedCapsule: closed,
        from: locator(capsule, indexed, row, chosen, value),
      };
      admitted.push({ row, item });
      report.recovered.push(row);
    } catch {
      report.pending.push({ ...row, disposition: "content-bad" });
    }
  }

  const groups = new Map<number, Admitted[]>();
  for (const entry of admitted) {
    const group = groups.get(entry.row.batch);
    if (group) group.push(entry);
    else groups.set(entry.row.batch, [entry]);
  }
  const pendingBatches = new Set(report.pending.map(row => row.batch));
  for (const batch of pendingBatches) if (!groups.has(batch)) groups.set(batch, []);
  report.batches = [...groups.entries()].sort(([a], [b]) => a - b).map(([number, entries]) => {
    const trace = replay(number, entries.map(entry => entry.item));
    const decision = evaluate(trace);
    if (decision.state === "held") {
      // A backup-only inspection that does not reach every replayed stage is a
      // stale-stage witness, not usable evidence for the newly completed work.
      const completed = new Set(trace.steps.map(step => step.step.sequence));
      for (const entry of entries) {
        const { row, item } = entry;
        if (item.value.slot !== "check" || !row.sources.includes("backup")) continue;
        const check = item.value;
        const covers = [...completed].every(sequence => sequence >= check.first && sequence <= check.last);
        if (!covers) row.disposition = "stale";
      }
    }
    return {
      batch: number, state: decision.state, covered: decision.covered,
      reasons: [...new Set(decision.reasons)],
    };
  });
  const stale = report.recovered.filter(row => row.disposition === "stale");
  if (stale.length) {
    report.recovered = report.recovered.filter(row => row.disposition !== "stale");
    report.pending.push(...stale);
  }
  return report;
}

function readBackupSafe(bytes: Buffer): BackupBlock {
  // The header bodyEnd is only trusted when the header itself parsed. When the
  // head directory is truncated the header fields are still structurally valid
  // (index() returns before footer evaluation), so bodyEnd remains usable.
  if (bytes.length < 24) return { status: "absent", location: 16, count: 0, entries: [] };
  const bodyEnd = bytes.readUInt32BE(16);
  try {
    return readBackup(bytes, bodyEnd);
  } catch {
    return { status: "malformed", location: bodyEnd + 16, count: 0, entries: [] };
  }
}

function locator(capsule: Capsule, indexed: ReturnType<typeof index>, row: SalvageRow,
  extent: Extent, value: Payload): Locator {
  return {
    label: capsule.label,
    serial: indexed.serial.toString(),
    slot: value.slot,
    edition: row.edition,
    offset: extent.offset,
    size: extent.size,
    digest: row.fingerprint,
  };
}

function reconcileCandidates(bytes: Buffer, primary: Candidate[], backup: Candidate[],
  report: SalvageReport): SalvageRow[] {
  // Keep each directory in its own keyed map so duplicate coordinates inside
  // one directory are not silently collapsed during the merge.
  const primaryByKey = new Map<string, Candidate>();
  const backupByKey = new Map<string, Candidate>();
  for (const candidate of primary) primaryByKey.set(key(candidate.entry), candidate);
  for (const candidate of backup) backupByKey.set(key(candidate.entry), candidate);
  const byKey = new Map<string, { primary?: Candidate; backup?: Candidate }>();
  for (const [entryKey, candidate] of primaryByKey) byKey.set(entryKey, { primary: candidate });
  for (const [entryKey, candidate] of backupByKey) {
    const cell = byKey.get(entryKey);
    if (cell) cell.backup = candidate;
    else byKey.set(entryKey, { backup: candidate });
  }

  // Two-level comparison. Directory cells are keyed by physical coordinates;
  // cells sharing coordinates are the same directory row. Cells are then mapped
  // to a logical record identity. A conflict arises only when the two
  // directories disagree *about the same logical record* (different extent or
  // content fingerprint). Old and new generations of an inspection, or
  // distinct stage records, have different identities and stay independent.
  const cells = [...byKey.values()];
  const groups = new Map<string, typeof cells>();
  for (const cell of cells) {
    const sample = cell.primary?.entry ?? cell.backup!.entry;
    const identity = logicalIdentity(bytes, sample);
    const group = groups.get(identity) ?? [];
    group.push(cell);
    groups.set(identity, group);
  }

  const allExtents = [...primary, ...backup].map(candidate => candidate.entry);
  const rows: SalvageRow[] = [];
  for (const group of groups.values()) {
    const sample = group[0].primary?.entry ?? group[0].backup!.entry;
    const conflicting = group.length > 1;
    if (conflicting) {
      const extents = group.flatMap(cell =>
        [cell.primary?.entry, cell.backup?.entry].filter((x): x is Entry => Boolean(x)));
      const unique = new Map(extents.map(entry => [extentKey(entry), entry]));
      const range: ConflictRange = {
        kind: "directory-conflict",
        batch: sample.batch,
        slot: sample.slot,
        extents: [...unique.values()].map(({ offset, size }) => ({ offset, size })),
        physicalStart: Math.min(...extents.map(entry => entry.offset)),
        physicalEnd: Math.max(...extents.map(entry => entry.offset + entry.size)),
      };
      report.conflicts.push(range);
      for (const cell of group) {
        rows.push(conflictRow(cell, range));
      }
      continue;
    }
    rows.push(admitRow(bytes, group[0], allExtents, report));
  }
  rows.sort((a, b) => a.batch - b.batch || a.slot.localeCompare(b.slot) ||
    (a.primary?.offset ?? a.backup?.offset ?? 0) - (b.primary?.offset ?? b.backup?.offset ?? 0));
  return rows;
}

function conflictRow(cell: { primary?: Candidate; backup?: Candidate }, range: ConflictRange): SalvageRow {
  const sources: DirectoryKind[] = [];
  const directoryLocation: number[] = [];
  let primary: Extent | undefined;
  let backup: Extent | undefined;
  let fingerprint = "";
  const sample = cell.primary?.entry ?? cell.backup!.entry;
  if (cell.primary) {
    sources.push("primary");
    primary = { offset: cell.primary.entry.offset, size: cell.primary.entry.size };
    fingerprint = cell.primary.entry.fingerprint;
    directoryLocation.push(cell.primary.directoryLocation);
  }
  if (cell.backup) {
    sources.push("backup");
    backup = { offset: cell.backup.entry.offset, size: cell.backup.entry.size };
    fingerprint ||= cell.backup.entry.fingerprint;
    directoryLocation.push(cell.backup.directoryLocation);
  }
  const row: SalvageRow = {
    slot: sample.slot, edition: sample.edition, batch: sample.batch, sources,
    disposition: "directory-conflict", conflictExtents: range.extents,
    fingerprint, directoryLocation,
  };
  if (primary) row.primary = primary;
  if (backup) row.backup = backup;
  return row;
}

function admitRow(bytes: Buffer, cell: { primary?: Candidate; backup?: Candidate },
  allExtents: Entry[], report: SalvageReport): SalvageRow {
  const sources: DirectoryKind[] = [];
  const directoryLocation: number[] = [];
  const primaryEntry = cell.primary?.entry;
  const backupEntry = cell.backup?.entry;
  if (cell.primary) {
    sources.push("primary");
    directoryLocation.push(cell.primary!.directoryLocation);
  }
  if (cell.backup) {
    sources.push("backup");
    directoryLocation.push(cell.backup!.directoryLocation);
  }
  const entry = primaryEntry ?? backupEntry!;
  const primary = primaryEntry ? { offset: primaryEntry.offset, size: primaryEntry.size } : undefined;
  const backup = backupEntry ? { offset: backupEntry.offset, size: backupEntry.size } : undefined;
  const base: SalvageRow = {
    slot: entry.slot, edition: entry.edition, batch: entry.batch, sources,
    disposition: "recovered", conflictExtents: [],
    fingerprint: entry.fingerprint, directoryLocation,
  };
  if (primary) base.primary = primary;
  if (backup) base.backup = backup;

  // Overlap with any other claimed extent isolates both parties, regardless of
  // which directory introduced them.
  const rivals = allExtents.filter(other =>
    other !== primaryEntry && other !== backupEntry &&
    ((primaryEntry ? overlaps(primaryEntry, other) : false) ||
      (backupEntry ? overlaps(backupEntry, other) : false)));
  if (rivals.length) {
    const extents = [...new Map([entry, ...rivals].map(rival =>
      [extentKey(rival), { offset: rival.offset, size: rival.size }])).values()];
    const range: ConflictRange = {
      kind: "extent-overlap", batch: entry.batch, slot: entry.slot, extents,
      physicalStart: Math.min(...extents.map(extent => extent.offset)),
      physicalEnd: Math.max(...extents.map(extent => extent.offset + extent.size)),
    };
    report.conflicts.push(range);
    base.disposition = "extent-overlap";
    base.conflictExtents = range.extents;
    return base;
  }

  const claimed = primary ?? backup!;
  if (claimed.offset + claimed.size > bytes.length || digestAt(bytes, claimed) !== entry.fingerprint) {
    base.disposition = "content-bad";
    return base;
  }
  if (sources.length === 2) base.disposition = "confirmed";
  else if (cell.primary) base.disposition = "primary-only";
  else base.disposition = "recovered";
  return base;
}

/**
 * Reconciles every capsule independently. Damage in one capsule (or one batch
 * inside a capsule) never contributes to another capsule's verdict.
 */
export function reconcile(capsules: readonly Capsule[]): SalvageReport[] {
  return capsules.map(reconcileCapsule)
    .sort((a, b) => a.label.localeCompare(b.label));
}
