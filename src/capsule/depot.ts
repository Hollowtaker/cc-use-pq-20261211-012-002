import { index } from "./layout.js";
import type { Capsule } from "./intake.js";

export interface Receipt {
  label: string;
  serial: string;
  digest: string;
  bytes: number;
  arrived: number;
}
export interface Depot {
  version: "coating-depot/1";
  site: string;
  issued: number;
  from: number;
  receipts: Receipt[];
}

export interface Selection {
  eligible: Capsule[];
  absent: string[];
  late: string[];
  changed: { label: string; reason: string }[];
  unlisted: string[];
}
const labelPattern = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/;

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function readDepot(input: unknown): Depot {
  if (!input || typeof input !== "object") throw new Error("invalid depot");
  const source = input as Partial<Depot>;
  if (source.version !== "coating-depot/1" || typeof source.site !== "string" || !labelPattern.test(source.site) ||
      !timestamp(source.issued) || !timestamp(source.from) || source.from > source.issued ||
      !Array.isArray(source.receipts) || source.receipts.length > 32) {
    throw new Error("invalid depot header");
  }
  const labels = new Set<string>();
  const receipts = source.receipts.map(row => {
    if (!row || typeof row.label !== "string" || !labelPattern.test(row.label) || labels.has(row.label) ||
        typeof row.serial !== "string" || !/^[1-9][0-9]{0,19}$/.test(row.serial) ||
        BigInt(row.serial) > 0xffffffffffffffffn || typeof row.digest !== "string" || !/^[0-9a-f]{64}$/.test(row.digest) ||
        !timestamp(row.arrived) || row.arrived < source.from! || row.arrived > source.issued! ||
        !timestamp(row.bytes) || row.bytes < 24 || row.bytes > 4 * 1024 * 1024) {
      throw new Error("invalid or duplicate depot receipt");
    }
    labels.add(row.label);
    const { label, serial, digest, bytes, arrived } = row;
    return { label, serial, digest, bytes, arrived };
  });
  return { version: source.version, site: source.site, issued: source.issued, from: source.from, receipts };
}

export function depot(site: string, issued: number, from: number, files: { capsule: Capsule; arrived: number }[]): Depot {
  return readDepot({
    version: "coating-depot/1", site, issued, from,
    receipts: files.map(row => {
      const content = index(row.capsule.bytes);
      return {
        label: row.capsule.label, arrived: row.arrived, serial: content.serial.toString(),
        digest: content.material, bytes: row.capsule.bytes.length,
      };
    }).sort((a, b) => a.arrived - b.arrived || a.label.localeCompare(b.label)),
  });
}

export function select(depot: Depot, files: Capsule[], asOf: number): Selection {
  if (!timestamp(asOf) || asOf < depot.from || asOf > depot.issued) throw new Error("cutoff outside depot interval");
  const provided = new Map(files.map(row => [row.label, row]));
  if (provided.size !== files.length) throw new Error("duplicate available source");
  const listed = new Set(depot.receipts.map(row => row.label));
  const selection: Selection = {
    eligible: [], absent: [], late: [], changed: [], unlisted: files.map(x => x.label).filter(label => !listed.has(label)),
  };
  for (const item of depot.receipts) {
    if (item.arrived > asOf) {
      selection.late.push(item.label);
      continue;
    }
    const file = provided.get(item.label);
    if (!file) {
      selection.absent.push(item.label);
      continue;
    }
    if (item.bytes !== file.bytes.length) {
      selection.changed.push({ label: item.label, reason: "size differs" });
      continue;
    }
    try {
      const actual = index(file.bytes);
      if (actual.serial.toString() !== item.serial) {
        selection.changed.push({ label: item.label, reason: "serial differs" });
      } else if (actual.material !== item.digest) {
        selection.changed.push({ label: item.label, reason: "digest differs" });
      } else {
        selection.eligible.push(file);
      }
    } catch {
      selection.changed.push({ label: item.label, reason: "invalid capsule" });
    }
  }
  return selection;
}
