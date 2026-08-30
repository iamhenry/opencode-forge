#!/usr/bin/env bun
/**
 * Compare a bench report against the recorded baseline.
 *
 * Usage:
 *   bun bench/compare.ts [reportPath] [--baseline path]
 *
 * Defaults: reportPath = bench/reports/last-run.json,
 *           baseline   = bench/baseline/forge-v<package version>.json
 *
 * Writes the comparison JSON to stdout; human summary goes to stderr.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { compareReports, validateReportShape, type BenchReport } from "./report.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

function parseFlags(argv: string[]) {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else flags[key] = true;
  }
  return flags;
}

async function loadReport(p: string, label: string): Promise<BenchReport> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(p, "utf8"));
  } catch (e) {
    throw new Error(`cannot read ${label} report at ${p}: ${(e as Error).message}`);
  }
  const errors = validateReportShape(raw);
  if (errors.length > 0) throw new Error(`malformed ${label} report (${p}):\n${errors.join("\n")}`);
  return raw as BenchReport;
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const positional = process.argv.slice(2).filter((a) => !a.startsWith("--") && a !== (flags["baseline"] as string));
  const reportPath = positional[0] ?? path.join(REPO_ROOT, "bench", "reports", "last-run.json");
  const version = JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8")).version as string;
  const baselinePath = typeof flags["baseline"] === "string" ? (flags["baseline"] as string) : path.join(REPO_ROOT, "bench", "baseline", `forge-v${version}.json`);

  const baseline = await loadReport(baselinePath, "baseline");
  const current = await loadReport(path.resolve(reportPath), "current");

  const comparison = compareReports(baseline, current);
  console.log(JSON.stringify(comparison, null, 2));

  const agg = comparison.aggregate as Record<string, Record<string, unknown>>;
  console.error(
    `bench: grading passed — baseline ${agg.baseline!.cases_passed_grading}/${agg.baseline!.cases_total}, current ${agg.current!.cases_passed_grading}/${agg.current!.cases_total}` +
      (comparison.models_differ ? " | NOTE: models differ between baseline and current runs" : ""),
  );
  const gradeChanged = (comparison.cases as { case_id: string; deltas: { grade_changed: boolean | null } }[]).filter((c) => c.deltas.grade_changed === true);
  for (const c of gradeChanged) console.error(`bench: grade changed for case "${c.case_id}"`);
  if (gradeChanged.length > 0) process.exit(2);
  process.exit(0);
}

main().catch((e) => {
  console.error(`bench compare: ${(e as Error).message}`);
  process.exit(1);
});
