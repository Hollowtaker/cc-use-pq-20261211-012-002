import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { Capsule } from "../capsule/intake.js";
import type { Witness } from "./witness.js";

function labels(raw: unknown): { label: string; file: string }[] {
  if (!raw || typeof raw !== "object" || !("capsules" in raw) ||
      !Array.isArray(raw.capsules) || raw.capsules.length > 32) {
    throw new Error("invalid capsule list");
  }
  return raw.capsules.map(item => {
    if (!item || typeof item !== "object" || typeof item.label !== "string" ||
        typeof item.file !== "string" || !item.file || isAbsolute(item.file)) {
      throw new Error("invalid capsule location");
    }
    return { label: item.label, file: item.file };
  });
}

async function smallFile(path: string, max: number): Promise<Buffer> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > max) throw new Error("not a permitted file: " + path);
  const data = await readFile(path);
  if (data.length > max) throw new Error("file exceeds limit: " + path);
  return data;
}

export async function loadManifest(path: string): Promise<Capsule[]> {
  const manifest = await realpath(path);
  const folder = dirname(manifest);
  const data = labels(JSON.parse((await smallFile(manifest, 64 * 1024)).toString("utf8")));
  const capsules: Capsule[] = [];
  let remaining = 32 * 1024 * 1024;
  for (const entry of data) {
    const file = await realpath(resolve(folder, entry.file));
    const target = relative(folder, file);
    if (!target || isAbsolute(target) || target === ".." || target.startsWith(".." + sep)) {
      throw new Error("capsule path leaves manifest folder");
    }
    const bytes = await smallFile(file, Math.min(4 * 1024 * 1024, remaining));
    remaining -= bytes.length;
    capsules.push({ label: entry.label, bytes });
  }
  return capsules;
}

export async function saveWitness(file: string, data: Witness): Promise<void> {
  await writeFile(file, JSON.stringify(data) + "\n", { flag: "wx" });
}

export async function readWitness(file: string): Promise<Witness> {
  const input = JSON.parse((await smallFile(file, 256 * 1024)).toString("utf8"));
  if (!input || input.protocol !== "coating-witness/1" ||
      typeof input.signature !== "string" || !/^[a-f0-9]{64}$/.test(input.signature) ||
      !input.facts || !Number.isInteger(input.facts.batch) || !Array.isArray(input.facts.evidence) ||
      !Array.isArray(input.facts.sources) || input.facts.sources.length > 32 ||
      input.facts.sources.some((row: unknown) => !row || typeof row !== "object" ||
        !("label" in row) || typeof row.label !== "string" ||
        !("digest" in row) || typeof row.digest !== "string" || !/^[a-f0-9]{64}$/.test(row.digest))) {
    throw new Error("invalid witness file");
  }
  return input;
}
