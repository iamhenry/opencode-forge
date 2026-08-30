#!/usr/bin/env bun
/**
 * Freeze a capability record as the champion.
 *
 * Usage:
 *   bun bench/freeze-champion.ts <capability-record.json>
 *
 * Copies the record to bench/champion/capability.json. Run once per forge
 * version after `bun run bench:capability`; the file is committed and
 * treated as frozen thereafter.
 */

import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { validateCapabilityRecord } from "./capability.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CHAMPION_DIR = path.join(REPO_ROOT, "bench", "champion");

async function main() {
  const srcPath = process.argv[2];
  if (!srcPath || srcPath.startsWith("--")) {
    console.error("usage: bun bench/freeze-champion.ts <capability-record.json>");
    process.exit(1);
  }
  const raw = await readFile(path.resolve(srcPath), "utf8");
  const record = validateCapabilityRecord(JSON.parse(raw));
  await mkdir(CHAMPION_DIR, { recursive: true });
  const dest = path.join(CHAMPION_DIR, "capability.json");
  const replacing = process.argv.includes("--replace");
  if (!replacing) {
    try {
      await access(dest);
      throw new Error("champion already exists; pass --replace to replace it deliberately");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  await writeFile(dest, JSON.stringify(record, null, 2) + "\n");
  console.log(`champion frozen: ${dest}`);
}

await main().catch((e) => {
  console.error(`freeze-champion: BLOCKED — ${(e as Error).message}`);
  process.exit(1);
});
