import { createHash } from "node:crypto";

const magic = Buffer.from("CCT1", "ascii");
const end = Buffer.from("CTOK", "ascii");
const backupMagic = Buffer.from("CTBK", "ascii");
const headerSize = 24;
const rowSize = 32;
const trailerSize = 16;
const backupHeadSize = 8;
const backupTailSize = 12;
const itemLimit = 16_384;
const directoryLimit = 4096;
const capsuleLimit = 4 * 1024 * 1024;
export const slots = ["recipe", "step", "check", "close"] as const;
export type Slot = typeof slots[number];

export interface Entry {
  slot: Slot;
  edition: number;
  batch: number;
  offset: number;
  size: number;
  fingerprint: string;
}
export interface Issue {
  code: "directory-truncated" | "entry-invalid" | "entry-overlap" | "entry-content" | "body-truncated" | "footer";
  location: number;
  slot?: Slot;
  batch?: number;
}
export interface Index {
  serial: bigint;
  entries: Entry[];
  issues: Issue[];
  closed: boolean;
  material: string;
}
export interface Piece {
  slot: Slot;
  edition: number;
  batch: number;
  payload: Buffer;
}
export type BackupStatus = "verified" | "absent" | "truncated" | "digest-mismatch" | "malformed";
export interface BackupBlock {
  status: BackupStatus;
  location: number;
  count: number;
  entries: Entry[];
}

export function hash(bytes: Buffer): Buffer {
  return createHash("sha256").update(bytes).digest();
}

function header(bytes: Buffer) {
  if (bytes.length < headerSize || bytes.length > capsuleLimit || !magic.equals(bytes.subarray(0, 4))) {
    throw new Error("unrecognizable capsule header");
  }
  const count = bytes.readUInt16BE(4);
  const directoryEnd = headerSize + count * rowSize;
  const bodyEnd = bytes.readUInt32BE(16);
  if (!count || count > directoryLimit || bodyEnd < directoryEnd || bodyEnd + trailerSize > capsuleLimit ||
      bytes.readUInt16BE(6) !== rowSize || bytes.readUInt32BE(20) !== 0 || bytes.readBigUInt64BE(8) === 0n) {
    throw new Error("invalid capsule header");
  }
  return { count, directoryEnd, bodyEnd, serial: bytes.readBigUInt64BE(8) };
}

export function index(bytes: Buffer): Index {
  const head = header(bytes);
  const entries: Entry[] = [];
  const issues: Issue[] = [];
  const material = hash(bytes).toString("hex");
  if (head.directoryEnd > bytes.length) {
    issues.push({ code: "directory-truncated", location: bytes.length });
    return { serial: head.serial, entries, issues, closed: false, material };
  }
  const candidates: Entry[] = [];
  for (let row = 0; row < head.count; row++) {
    const p = headerSize + row * rowSize;
    const slot = slots[bytes[p] - 1];
    const edition = bytes[p + 1];
    const batch = bytes.readUInt32BE(p + 4);
    const offset = bytes.readUInt32BE(p + 8);
    const size = bytes.readUInt32BE(p + 12);
    if (!slot || (edition !== 1 && edition !== 2) || bytes.readUInt16BE(p + 2) !== 0 ||
        batch === 0 || size === 0 || size > itemLimit || offset < head.directoryEnd || offset + size > head.bodyEnd) {
      issues.push({ code: "entry-invalid", location: p, slot, batch });
      continue;
    }
    candidates.push({ slot, edition, batch, offset, size, fingerprint: bytes.subarray(p + 16, p + rowSize).toString("hex") });
  }
  candidates.sort((a, b) => a.offset - b.offset || a.size - b.size);
  const overlaps = new Set<Entry>();
  let longest: Entry | undefined;
  for (const entry of candidates) {
    if (longest && longest.offset + longest.size > entry.offset) {
      overlaps.add(entry);
      overlaps.add(longest);
    }
    if (!longest || entry.offset + entry.size >= longest.offset + longest.size) longest = entry;
  }
  for (const entry of candidates) {
    const { offset, size, slot, batch } = entry;
    if (overlaps.has(entry)) {
      issues.push({ code: "entry-overlap", location: offset, slot, batch });
      continue;
    }
    if (offset + size > bytes.length) {
      issues.push({ code: "body-truncated", location: offset, slot, batch });
      continue;
    }
    const fingerprint = hash(bytes.subarray(offset, offset + size)).subarray(0, 16).toString("hex");
    if (fingerprint !== entry.fingerprint) {
      issues.push({ code: "entry-content", location: offset, slot, batch });
      continue;
    }
    entries.push(entry);
  }
  // The CTOK footer sits at bodyEnd; a verified backup directory may follow it,
  // so the footer is evaluated in place instead of requiring end-of-file.
  if (bytes.length < head.bodyEnd + trailerSize) {
    issues.push({ code: "footer", location: Math.min(head.bodyEnd, bytes.length) });
  } else {
    const trailer = bytes.subarray(head.bodyEnd, head.bodyEnd + trailerSize);
    const closed = end.equals(trailer.subarray(0, 4)) &&
      hash(bytes.subarray(0, head.bodyEnd)).subarray(0, 12).equals(trailer.subarray(4));
    if (!closed) issues.push({ code: "footer", location: head.bodyEnd });
    return { serial: head.serial, entries, issues, closed, material };
  }
  return { serial: head.serial, entries, issues, closed: false, material };
}

function rowAt(bytes: Buffer, p: number, directoryEnd: number, bodyEnd: number): Entry | null {
  const slot = slots[bytes[p] - 1];
  const edition = bytes[p + 1];
  const batch = bytes.readUInt32BE(p + 4);
  const offset = bytes.readUInt32BE(p + 8);
  const size = bytes.readUInt32BE(p + 12);
  if (!slot || (edition !== 1 && edition !== 2) || bytes.readUInt16BE(p + 2) !== 0 ||
      batch === 0 || size === 0 || size > itemLimit || offset < directoryEnd || offset + size > bodyEnd) {
    return null;
  }
  return { slot, edition, batch, offset, size, fingerprint: bytes.subarray(p + 16, p + rowSize).toString("hex") };
}

function parseDirectoryRows(bytes: Buffer, origin: number, count: number, directoryEnd: number, bodyEnd: number): {
  entries: Entry[]; invalid: number[];
} {
  const entries: Entry[] = [];
  const invalid: number[] = [];
  for (let row = 0; row < count; row++) {
    const p = origin + row * rowSize;
    const entry = rowAt(bytes, p, directoryEnd, bodyEnd);
    if (!entry) invalid.push(p);
    else entries.push(entry);
  }
  return { entries, invalid };
}

/**
 * Locates the optional backup directory block written after the CTOK footer.
 * The block is self-describing: CTBK marker, row count, directory rows and a
 * trailer holding the SHA-256 over marker, count and rows (12 prefix bytes).
 * A missing, truncated or tampered block is reported rather than thrown so a
 * damaged backup never hides the primary directory result.
 */
export function readBackup(bytes: Buffer, bodyEnd: number): BackupBlock {
  const markerAt = bodyEnd + trailerSize;
  if (markerAt >= bytes.length) return { status: "absent", location: markerAt, count: 0, entries: [] };
  const location = markerAt;
  if (bytes.length - markerAt < backupHeadSize) {
    return { status: "truncated", location, count: 0, entries: [] };
  }
  if (!backupMagic.equals(bytes.subarray(markerAt, markerAt + 4))) {
    return { status: "malformed", location, count: 0, entries: [] };
  }
  const count = bytes.readUInt16BE(markerAt + 4);
  if (!count || count > directoryLimit || bytes.readUInt16BE(markerAt + 6) !== 0) {
    return { status: "malformed", location, count, entries: [] };
  }
  const rowOrigin = markerAt + backupHeadSize;
  const rowsEnd = rowOrigin + count * rowSize;
  const blockEnd = rowsEnd + backupTailSize;
  if (blockEnd > bytes.length) return { status: "truncated", location, count, entries: [] };
  const digest = hash(bytes.subarray(markerAt, rowsEnd)).subarray(0, 12);
  if (!digest.equals(bytes.subarray(rowsEnd, rowsEnd + 12))) {
    return { status: "digest-mismatch", location, count, entries: [] };
  }
  // The backup directory describes extents inside the same body the header
  // claims; rows that cannot belong there are surfaced as malformed.
  const { entries, invalid } = parseDirectoryRows(bytes, rowOrigin, count, headerSize, bodyEnd);
  if (invalid.length) return { status: "malformed", location, count, entries: [] };
  return { status: "verified", location, count, entries };
}

export function writeBackup(rows: readonly Entry[]): Buffer {
  if (!rows.length || rows.length > directoryLimit) throw new RangeError("invalid backup row count");
  return buildBackup(rows);
}

function buildBackup(rows: readonly Entry[]): Buffer {
  const head = Buffer.alloc(backupHeadSize);
  backupMagic.copy(head);
  head.writeUInt16BE(rows.length, 4);
  const directory = Buffer.alloc(rows.length * rowSize);
  for (const [row, entry] of rows.entries()) {
    const p = row * rowSize;
    directory[p] = slots.indexOf(entry.slot) + 1;
    directory[p + 1] = entry.edition;
    directory.writeUInt16BE(0, p + 2);
    directory.writeUInt32BE(entry.batch, p + 4);
    directory.writeUInt32BE(entry.offset, p + 8);
    directory.writeUInt32BE(entry.size, p + 12);
    Buffer.from(entry.fingerprint, "hex").copy(directory, p + 16);
  }
  const digest = hash(Buffer.concat([head, directory])).subarray(0, 12);
  return Buffer.concat([head, directory, digest]);
}

export function wrap(serial: bigint, pieces: readonly Piece[], options: { backup?: boolean } = {}): Buffer {
  if (serial < 1n || serial > 0xffffffffffffffffn || !pieces.length || pieces.length > directoryLimit) {
    throw new RangeError("invalid capsule identity or count");
  }
  const bodyStart = headerSize + pieces.length * rowSize;
  const bodyEnd = bodyStart + pieces.reduce((n, piece) => n + piece.payload.length, 0);
  if (bodyEnd + trailerSize > capsuleLimit) throw new RangeError("capsule too large");
  const buffer = Buffer.alloc(bodyEnd + trailerSize);
  magic.copy(buffer);
  buffer.writeUInt16BE(pieces.length, 4);
  buffer.writeUInt16BE(rowSize, 6);
  buffer.writeBigUInt64BE(serial, 8);
  buffer.writeUInt32BE(bodyEnd, 16);
  let offset = bodyStart;
  const rows: Entry[] = [];
  for (const [row, piece] of pieces.entries()) {
    const p = headerSize + row * rowSize;
    const slot = slots.indexOf(piece.slot) + 1;
    const { batch, edition, payload } = piece;
    if (!slot || !Number.isInteger(batch) || batch < 1 || batch > 0xffffffff ||
        ![1, 2].includes(edition) || !payload.length || payload.length > itemLimit) {
      throw new Error("invalid piece");
    }
    buffer[p] = slot;
    buffer[p + 1] = edition;
    buffer.writeUInt32BE(batch, p + 4);
    buffer.writeUInt32BE(offset, p + 8);
    buffer.writeUInt32BE(payload.length, p + 12);
    hash(payload).copy(buffer, p + 16, 0, 16);
    payload.copy(buffer, offset);
    rows.push({
      slot: piece.slot, edition, batch, offset, size: payload.length,
      fingerprint: hash(payload).subarray(0, 16).toString("hex"),
    });
    offset += payload.length;
  }
  end.copy(buffer, bodyEnd);
  hash(buffer.subarray(0, bodyEnd)).copy(buffer, bodyEnd + 4, 0, 12);
  if (!options.backup) return buffer;
  const backup = buildBackup(rows);
  if (buffer.length + backup.length > capsuleLimit) throw new RangeError("capsule too large");
  return Buffer.concat([buffer, backup]);
}
