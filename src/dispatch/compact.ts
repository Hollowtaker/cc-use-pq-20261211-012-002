import { type Capsule } from "../capsule/intake.js";
import { hash, index } from "../capsule/layout.js";
import { checkHandover, type Ticket } from "./handover.js";

export interface PackedFile {
  name: string;
  digest: string;
  size: number;
  content: string;
}
export interface Bundle {
  format: "coating-bundle/1";
  ticket: Ticket;
  files: PackedFile[];
  indexDigest: string;
}
export interface Receipt {
  ready: number[];
  unavailable: string[];
  damaged: string[];
  invalidBatches: { batch: number; reason: string }[];
  ok: boolean;
  reason?: string;
}
const fileLimit = 4 * 1024 * 1024;
const bundleLimit = 16 * 1024 * 1024;
const label = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/;
const fingerprint = /^[0-9a-f]{64}$/;

function digestDirectory(ticket: Ticket, files: PackedFile[]): string {
  return hash(Buffer.from(JSON.stringify([ticket.digest, files.map(file => [file.name, file.size, file.digest])]))).toString("hex");
}

function expectedFiles(ticket: Ticket): Map<string, string> {
  const expected = new Map<string, string>();
  if (!ticket || !Array.isArray(ticket.batches) || ticket.batches.length > 128) throw new Error("invalid ticket");
  for (const witness of ticket.batches) {
    if (!witness?.facts || !Array.isArray(witness.facts.sources) || witness.facts.sources.length > 32) {
      throw new Error("invalid witness sources");
    }
    for (const file of witness.facts.sources) {
      if (!file || typeof file.label !== "string" || !label.test(file.label) ||
          typeof file.digest !== "string" || !fingerprint.test(file.digest)) {
        throw new Error("invalid source identity");
      }
      const existing = expected.get(file.label);
      if (existing && file.digest !== existing) throw new Error("witnesses disagree about source");
      expected.set(file.label, file.digest);
    }
  }
  if (expected.size > 32) throw new Error("too many attachments");
  return expected;
}

function ordered(input: Capsule[]): Map<string, Buffer> {
  const files = new Map(input.map(row => [row.label, row.bytes]));
  if (files.size !== input.length) throw new Error("duplicate available attachment");
  return files;
}

export function packTicket(ticket: Ticket, input: Capsule[], limit: number): Bundle {
  if (!Number.isSafeInteger(limit) || limit < 512 || limit > bundleLimit) throw new Error("invalid bundle cap");
  const expected = expectedFiles(ticket);
  const available = ordered(input);
  const files: PackedFile[] = [];
  const sources: Capsule[] = [];
  let total = 0;
  for (const [name, digest] of [...expected.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const bytes = available.get(name);
    if (!bytes || bytes.length > fileLimit || hash(bytes).toString("hex") !== digest) {
      throw new Error("attachment missing or different: " + name);
    }
    total += bytes.length;
    if (total > limit) throw new Error("bundle exceeds cap");
    const indexed = index(bytes);
    if (!indexed.closed) throw new Error("witness source is incomplete");
    sources.push({ label: name, bytes });
    files.push({ name, digest, size: bytes.length, content: bytes.toString("base64") });
  }
  const transfer = checkHandover(ticket, ticket.site, sources);
  if (transfer.rejected.length) throw new Error("isolated ticket sources cannot be verified");
  const output: Bundle = { format: "coating-bundle/1", ticket, files, indexDigest: digestDirectory(ticket, files) };
  if (Buffer.byteLength(JSON.stringify(output)) > limit) throw new Error("bundle exceeds cap");
  return output;
}

function fileBytes(file: PackedFile): Buffer | undefined {
  if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > fileLimit || typeof file.content !== "string" ||
      file.content.length !== 4 * Math.ceil(file.size / 3) || /[^A-Za-z0-9+/=]/.test(file.content)) {
    return undefined;
  }
  const raw = Buffer.from(file.content, "base64");
  return raw.length === file.size && raw.toString("base64") === file.content &&
    hash(raw).toString("hex") === file.digest ? raw : undefined;
}

export function openBundle(bundle: Bundle, site: string): Receipt {
  const result: Receipt = { ready: [], unavailable: [], damaged: [], invalidBatches: [], ok: false };
  if (!bundle || bundle.format !== "coating-bundle/1" || bundle.ticket?.site !== site ||
      !Array.isArray(bundle.files) || bundle.files.length > 32) {
    return { ...result, reason: "bundle format, destination, or count differs" };
  }
  try {
    const expected = expectedFiles(bundle.ticket);
    const found = new Set<string>();
    const sources: Capsule[] = [];
    let bytes = 0;
    for (const file of bundle.files) {
      if (!file || typeof file.name !== "string" || !expected.has(file.name) ||
          expected.get(file.name) !== file.digest || found.has(file.name)) {
        return { ...result, reason: "attachment directory differs from ticket" };
      }
      found.add(file.name);
      const body = fileBytes(file);
      if (!body) {
        result.damaged.push(file.name);
        continue;
      }
      bytes += body.length;
      if (bytes > bundleLimit) return { ...result, reason: "bundle exceeds cap" };
      sources.push({ label: file.name, bytes: body });
    }
    result.unavailable = [...expected.keys()].filter(name => !found.has(name));
    if (result.unavailable.length || result.damaged.length) return { ...result, reason: "attachment incomplete" };
    if (digestDirectory(bundle.ticket, bundle.files) !== bundle.indexDigest) {
      return { ...result, reason: "bundle index digest differs" };
    }
    const checked = checkHandover(bundle.ticket, site, sources);
    result.ready = checked.accepted;
    result.invalidBatches = checked.rejected;
    result.ok = !checked.rejected.length;
    return result;
  } catch (error) {
    return { ...result, reason: (error as Error).message };
  }
}
