import { createHash } from "node:crypto";

const magic = Buffer.from("CCT1", "ascii");
const end = Buffer.from("CTOK", "ascii");
const headerSize = 24;
const rowSize = 32;
const trailerSize = 16;
const itemLimit = 16_384;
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
  if (!count || count > 1024 || bodyEnd < directoryEnd || bodyEnd + trailerSize > capsuleLimit ||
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
  const trailer = bytes.subarray(head.bodyEnd);
  const closed = trailer.length === trailerSize && end.equals(trailer.subarray(0, 4)) &&
    hash(bytes.subarray(0, head.bodyEnd)).subarray(0, 12).equals(trailer.subarray(4));
  if (!closed) issues.push({ code: "footer", location: Math.min(head.bodyEnd, bytes.length) });
  return { serial: head.serial, entries, issues, closed, material };
}

export function wrap(serial: bigint, pieces: readonly Piece[]): Buffer {
  if (serial < 1n || serial > 0xffffffffffffffffn || !pieces.length || pieces.length > 1024) {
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
    offset += payload.length;
  }
  end.copy(buffer, bodyEnd);
  hash(buffer.subarray(0, bodyEnd)).copy(buffer, bodyEnd + 4, 0, 12);
  return buffer;
}
