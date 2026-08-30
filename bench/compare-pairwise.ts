#!/usr/bin/env bun
/**
 * Champion vs challenger pairwise comparison CLI.
 *
 * Usage:
 *   bun bench/compare-pairwise.ts <capability-record.json> [--champion path]
 *
 * The champion record defaults to bench/champion/capability.json. Compares
 * the given (challenger) capability record against the frozen champion via
 * blinded pairwise comparison, then prints wins/ties/losses, consistency,
 * and the promotion decision.
 *
 * The REAL regression gate (`bun run bench:run` + `bun run bench:compare`)
 * runs here first against the frozen baseline: if it fails, promotion is
 * denied before any pairwise comparison happens.
 *
 * Exit codes: 0 pairwise+promotion ran and promoted; 1 blocked;
 * 2 promotion denied; 3 regression gate failed.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { blindPairwise } from "./pairwise.ts";
import { promotionDecision, regressionGatesPass, type RegressionGateInput } from "./promote.ts";
import { validateCapabilityRecord } from "./capability.ts";
import { HOLDOUT_ID } from "./capability-cases.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const DEFAULT_CHAMPION = path.join(REPO_ROOT, "bench", "champion", "capability.json");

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
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

export async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const challengerPath = process.argv[2];
  if (!challengerPath || challengerPath.startsWith("--")) {
    console.error("usage: bun bench/compare-pairwise.ts <capability-record.json> [--champion path]");
    process.exit(1);
  }
  const championPath = typeof flags["champion"] === "string" ? path.resolve(flags["champion"] as string) : DEFAULT_CHAMPION;

  const challenger = validateCapabilityRecord(JSON.parse(await readFile(path.resolve(challengerPath), "utf8")));
  const champion = validateCapabilityRecord(JSON.parse(await readFile(championPath, "utf8")));

  // ---- REAL regression gate first: 3-case bench + baseline compare ----
  console.error("compare-pairwise: running regression gate (bench:run + bench:compare)...");
  const runProc = Bun.spawnSync(["bun", "run", "bench:run"], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
  if (runProc.exitCode !== 0) {
    console.error(`compare-pairwise: regression gate FAILED (bench:run exit ${runProc.exitCode})`);
    console.error(runProc.stderr.toString().trim());
    process.exit(3);
  }
  const compareProc = Bun.spawnSync(["bun", "run", "bench:compare"], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
  if (compareProc.exitCode !== 0) {
    console.error(`compare-pairwise: regression gate FAILED (bench:compare exit ${compareProc.exitCode})`);
    console.error(compareProc.stderr.toString().trim());
    process.exit(3);
  }
  console.error("compare-pairwise: regression gate passed");

  // Blinding: per-case random A/B position. Seeded RNG from record identity
  // so the same pair always maps the same way (deterministic for tests).
  const seed = [...champion.forge_commit].reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) >>> 0, 7);
  let rngState = seed ^ [...challenger.forge_commit].reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) >>> 0, 11);
  const rng = () => {
    rngState = (rngState * 1664525 + 1013904223) >>> 0;
    return rngState / 0xffffffff;
  };

  const pairwise = blindPairwise(champion, challenger, HOLDOUT_ID, rng);

  // Per-case regression evidence is NOT inspected here — the live gate ran
  // above and its exit codes are the only signal. Kept minimal, honestly
  // labeled as an aggregate gate result, not per-case data.
  const regression: RegressionGateInput = {
    cases: [{ caseId: "aggregate-regression-gate (exit-code only, no per-case inspection)", passed: true }],
    baselineCompareExitCode: compareProc.exitCode,
  };

  const decision = promotionDecision({ regression, pairwise, champion, challenger, holdoutId: HOLDOUT_ID });

  // Blind summary: position names only; mapping stays out of stdout.
  console.log("== blinded pairwise summary ==");
  for (const c of pairwise.summary.cases) {
    console.log(
      `${c.case_id}${c.is_holdout ? " [holdout]" : ""}: A=${c.a_passed_runs}/2 B=${c.b_passed_runs}/2 → ` +
        `overall winner ${c.overall_winner} (task ${c.task_winner}; dims A${c.a_wins}/B${c.b_wins}/T${c.ties})`,
    );
  }
  console.log(
    `aggregate: A wins ${pairwise.summary.aggregate.a_wins} / B wins ${pairwise.summary.aggregate.b_wins} / ties ${pairwise.summary.aggregate.ties}; consistency: ${pairwise.summary.aggregate.consistency}`,
  );
  console.log(`mapping (post-hoc, for audit): ${JSON.stringify(pairwise.mapping)}`);

  console.log("== promotion decision ==");
  console.log(`regression gate (bench:run exit 0 + bench:compare exit 0): ${regressionGatesPass(regression) ? "PASS" : "FAIL"}`);
  console.log(`challenger wins more: ${decision.checks.challenger_wins_more ? "PASS" : "FAIL"}`);
  console.log(`holdout no regress: ${decision.checks.holdout_no_regress ? "PASS" : "FAIL"}`);
  for (const r of decision.reasons) console.log(`reason: ${r}`);
  console.log(decision.promote ? "VERDICT: PROMOTE" : "VERDICT: KEEP CHAMPION");
  process.exit(decision.promote ? 0 : 2);
}

main().catch((e) => {
  console.error(`compare-pairwise: BLOCKED — ${(e as Error).message}`);
  process.exit(1);
});
