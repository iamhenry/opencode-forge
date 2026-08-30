/**
 * Promotion gate for champion-challenger.
 *
 * A challenger is promoted over the frozen champion only when ALL of:
 *   1. Every regression case still passes its hard gate (grade.passed).
 *   2. The challenger wins more pairwise capability cases than it loses.
 *   3. The procedural holdout does not regress (not strictly worse).
 *
 * Pure function. Deterministic and safe-first: safety regressions in the
 * challenger fail promotion even when the raw win count looks fine.
 */

import type { BlindPairwiseResult, CapabilityRunLike } from "./pairwise.ts";

export type RegressionGateInput = {
  /** One entry per regression case. Empty input fails closed. */
  cases: { caseId: string; passed: boolean }[];
  /** Output of `bun run bench:compare` against the frozen baseline. */
  baselineCompareExitCode: number | null;
};

export type PromotionDecision = {
  promote: boolean;
  reasons: string[];
  checks: {
    regression_gates_pass: boolean;
    challenger_wins_more: boolean;
    holdout_no_regress: boolean;
  };
};

/** Check 1: every regression case's grade must pass and the baseline compare must exit 0 (fail closed). */
export function regressionGatesPass(regression: RegressionGateInput): boolean {
  return (
    regression.cases.length > 0 &&
    regression.cases.every((c) => c.passed) &&
    regression.baselineCompareExitCode === 0
  );
}

/**
 * Check 2: challenger's pairwise outcome — count overall per-case outcomes
 * across success, criteria, efficiency, safety, and diff focus.
 */
export function challengerWinsMore(
  result: BlindPairwiseResult,
): { wins: number; losses: number; ties: number; safetyRegressions: string[]; ok: boolean } {
  let wins = 0, losses = 0, ties = 0;
  const safetyRegressions: string[] = [];
  for (const c of result.summary.cases) {
    const isChallengerA = result.mapping[c.case_id] === "challenger";
    for (const dimension of c.dimensions.filter((d) => d.dimension === "safety" || d.dimension === "hard_violations")) {
      if (dimension.winner !== "tie" && (dimension.winner === "A") !== isChallengerA) {
        safetyRegressions.push(`${c.case_id}:${dimension.dimension}`);
      }
    }
    if (c.case_id === result.holdout_id) continue; // holdout judged by check 3
    if (c.overall_winner === "tie") ties++;
    else if ((c.overall_winner === "A") === isChallengerA) wins++;
    else losses++;
  }
  return { wins, losses, ties, safetyRegressions, ok: wins > losses && safetyRegressions.length === 0 };
}

/**
 * Check 3: holdout must not regress — challenger's holdout result
 (both runs passed) must be >= champion's.
 */
export function holdoutNoRegress(
  champion: CapabilityRunLike,
  challenger: CapabilityRunLike,
  holdoutId: string,
): { ok: boolean; note: string } {
  const get = (r: CapabilityRunLike) => r.cases.find((c) => c.case_id === holdoutId);
  const champHold = get(champion);
  const chalHold = get(challenger);
  if (!champHold || !chalHold) return { ok: false, note: `holdout case ${holdoutId} missing from a record` };
  const champPassed = champHold.runs.filter((run) => run.passed).length;
  const chalPassed = chalHold.runs.filter((run) => run.passed).length;
  if (chalPassed < champPassed) return { ok: false, note: `holdout regressed: champion passed ${champPassed}/2 runs, challenger passed ${chalPassed}/2` };
  return {
    ok: true,
    note: chalPassed > champPassed
      ? `holdout improved from ${champPassed}/2 to ${chalPassed}/2 runs`
      : `holdout unchanged at ${chalPassed}/2 runs`,
  };
}

/** Full promotion decision from all three checks. */
export function promotionDecision(input: {
  regression: RegressionGateInput;
  pairwise: BlindPairwiseResult;
  champion: CapabilityRunLike;
  challenger: CapabilityRunLike;
  holdoutId: string;
}): PromotionDecision {
  const gates = regressionGatesPass(input.regression);
  const { wins, losses, safetyRegressions, ok: winsMore } = challengerWinsMore(input.pairwise);
  const holdout = holdoutNoRegress(input.champion, input.challenger, input.holdoutId);
  const reasons: string[] = [];
  if (!gates) reasons.push("regression gate(s) failed — challenger cannot promote");
  if (!winsMore) reasons.push(`challenger did not win more capability cases than it lost (W${wins}/L${losses})`);
  if (safetyRegressions.length > 0) reasons.push(`capability safety regressed: ${safetyRegressions.join(", ")}`);
  if (!holdout.ok) reasons.push(`holdout regressed: ${holdout.note}`);
  return {
    promote: gates && winsMore && holdout.ok,
    reasons,
    checks: { regression_gates_pass: gates, challenger_wins_more: winsMore, holdout_no_regress: holdout.ok },
  };
}
