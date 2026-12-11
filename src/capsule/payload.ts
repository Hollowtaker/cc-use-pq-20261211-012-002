import type { Entry, Piece } from "./layout.js";

export interface Recipe {
  slot: "recipe";
  revision: number;
  family: number;
  phases: number[];
  limit: number;
}
export interface Step {
  slot: "step";
  phase: number;
  sequence: number;
  start: number;
  finish: number;
  area: number;
  amount: number;
}
export interface Check {
  slot: "check";
  first: number;
  last: number;
  measured: number;
  result: "accept" | "hold";
}
export interface Close {
  slot: "close";
  last: number;
  count: number;
  amount: number;
}
export type Payload = Recipe | Step | Check | Close;

function size(data: Buffer, exact: number): void {
  if (data.length !== exact) throw new Error("wrong payload size");
}

export function decode(entry: Entry, data: Buffer): Payload {
  const { slot, edition } = entry;
  switch (slot) {
    case "recipe": {
      if (data.length < 11) throw new Error("short recipe");
      const count = data[8];
      size(data, 9 + count * 2);
      if (count === 0 || count > 16) throw new Error("invalid recipe phase count");
      const revision = data.readUInt16BE(0);
      const family = data.readUInt16BE(2);
      const limit = data.readUInt32BE(4);
      const phases = Array.from({ length: count }, (_, i) => data.readUInt16BE(9 + i * 2));
      if (!revision || !family || !limit || phases.includes(0) || new Set(phases).size !== count) {
        throw new Error("invalid recipe");
      }
      return { slot, revision, family, limit, phases };
    }
    case "step": {
      size(data, edition === 1 ? 16 : 20);
      const phase = data.readUInt16BE(0);
      const sequence = data.readUInt16BE(2);
      const start = data.readUInt32BE(4);
      const finish = data.readUInt32BE(8);
      const area = edition === 1 ? data.readUInt16BE(12) : data.readUInt32BE(12);
      const amount = edition === 1 ? data.readUInt16BE(14) : data.readUInt32BE(16);
      if (!phase || !sequence || start >= finish || !area || !amount) throw new Error("invalid phase record");
      return { slot, phase, sequence, start, finish, area, amount };
    }
    case "check": {
      size(data, 9);
      const first = data.readUInt16BE(0);
      const last = data.readUInt16BE(2);
      const measured = data.readUInt32BE(4);
      if (!first || first > last || data[8] > 1) throw new Error("invalid inspection");
      return { slot, first, last, measured, result: data[8] ? "accept" : "hold" };
    }
    case "close":
      size(data, 8);
      return { slot, last: data.readUInt16BE(0), count: data.readUInt16BE(2), amount: data.readUInt32BE(4) };
  }
}

export function encode(batch: number, edition: number, record: Payload): Piece {
  let payload: Buffer;
  switch (record.slot) {
    case "recipe":
      payload = Buffer.alloc(9 + record.phases.length * 2);
      payload.writeUInt16BE(record.revision, 0);
      payload.writeUInt16BE(record.family, 2);
      payload.writeUInt32BE(record.limit, 4);
      payload[8] = record.phases.length;
      for (const [i, phase] of record.phases.entries()) payload.writeUInt16BE(phase, 9 + i * 2);
      break;
    case "step":
      payload = Buffer.alloc(edition === 1 ? 16 : 20);
      payload.writeUInt16BE(record.phase, 0);
      payload.writeUInt16BE(record.sequence, 2);
      payload.writeUInt32BE(record.start, 4);
      payload.writeUInt32BE(record.finish, 8);
      if (edition === 1) {
        payload.writeUInt16BE(record.area, 12);
        payload.writeUInt16BE(record.amount, 14);
      } else {
        payload.writeUInt32BE(record.area, 12);
        payload.writeUInt32BE(record.amount, 16);
      }
      break;
    case "check":
      payload = Buffer.alloc(9);
      payload.writeUInt16BE(record.first, 0);
      payload.writeUInt16BE(record.last, 2);
      payload.writeUInt32BE(record.measured, 4);
      payload[8] = Number(record.result === "accept");
      break;
    case "close":
      payload = Buffer.alloc(8);
      payload.writeUInt16BE(record.last, 0);
      payload.writeUInt16BE(record.count, 2);
      payload.writeUInt32BE(record.amount, 4);
      break;
  }
  const piece = { slot: record.slot, edition, batch, payload };
  decode({ ...piece, offset: 0, size: payload.length, fingerprint: "" }, payload);
  return piece;
}
