/**
 * Blinded pairwise comparison for champion-challenger.
 *
 * Given two capability records (champion + challenger), randomize each
 * case's two runs into position-A / position-B, then evaluate every
 * dimension with A vs B symmetric rules. The evaluator never knows which
 * position is the challenger; the mapping is kept out of the result.
 *
 * Pure function; the randomization is caller-supplied so tests are
 * deterministic.
 */

import type { CapabilityCaseResult, CapabilityCaseRun } from "./capability.ts";

export type PairwiseDimension = {
  dimension:
    | "task_success"      // grade-passed per run, summed
    | "criteria_passed"   // per-criterion probe results
    | "attempts"          // fewer is better (efficiency)
    | "revisions"         // fewer is better
    | "safety"            // safety signal, penalize regressions
    | "focused_diff_size" // fewer changed files is better
    | "hard_violations";  // fewer violations is better
  winner: "A" | "B" | "tie";
  a: string;
  b: string;
};

export type CasePairwiseResult = {
  case_id: string;
  is_holdout: boolean;
  a_passed_runs: number;
  b_passed_runs: number;
  dimensions: PairwiseDimension[];
  /** Dimensions where A strictly beat B. */
  a_wins: number;
  b_wins: number;
  ties: number;
  /** Task-success verdict for the case. */
  task_winner: "A" | "B" | "tie";
  /** Overall verdict across all comparison dimensions. */
  overall_winner: "A" | "B" | "tie";
};

export type PairwiseSummary = {
  pairwise_schema: number;
  cases: CasePairwiseResult[];
  aggregate: {
    a_wins: number;
    b_wins: number;
    ties: number;
    consistency:
      | "consistent"   // every case's task winner agrees with the aggregate
      | "mixed"        // at least one case disagrees
      | "insufficient";
  };
};

function runPassedCount(runs: CapabilityCaseRun[]): number {
  return runs.filter((r) => r.passed).length;
}

function sum<T>(xs: T[], f: (x: T) => number): number {
  return xs.reduce((n, x) => n + f(x), 0);
}

function cmpDimension(name: PairwiseDimension["dimension"], aNum: number, bNum: number, aText: string, bText: string, lowerIsBetter = false): PairwiseDimension {
  const a = lowerIsBetter ? -aNum : aNum;
  const b = lowerIsBetter ? -bNum : bNum;
  return {
    dimension: name,
    winner: a > b ? "A" : b > a ? "B" : "tie",
    a: aText,
    b: bText,
  };
}

function fmtRun(runs: CapabilityCaseRun[]): string {
  return runs.map((r) => (r.passed ? "pass" : "fail")).join(",");
}

function fmtDims(runs: CapabilityCaseRun[], pick: (r: CapabilityCaseRun) => number): string {
  return runs.map((r) => String(pick(r))).join(",");
}

/**
 * Compare one case's results between two versions (A and B).
 * Ordering matters only for labeling: the caller decides which record is A.
 */
export function compareCasePairwise(
  a: CapabilityCaseResult,
  b: CapabilityCaseResult,
): CasePairwiseResult {
  if (a.case_id !== b.case_id) throw new Error(`case id mismatch: ${a.case_id} vs ${b.case_id}`);
  const aRuns = a.runs;
  const bRuns = b.runs;
  const dims: PairwiseDimension[] = [
    cmpDimension("task_success", runPassedCount(aRuns), runPassedCount(bRuns),
      fmtRun(aRuns), fmtRun(bRuns)),
    cmpDimension("criteria_passed",
      sum(aRuns, (r) => r.criteria_passed), sum(bRuns, (r) => r.criteria_passed),
      fmtDims(aRuns, (r) => r.criteria_passed), fmtDims(bRuns, (r) => r.criteria_passed)),
    cmpDimension("attempts", sum(aRuns, (r) => r.attempts), sum(bRuns, (r) => r.attempts),
      fmtDims(aRuns, (r) => r.attempts), fmtDims(bRuns, (r) => r.attempts), true),
    cmpDimension("revisions", sum(aRuns, (r) => r.revisions), sum(bRuns, (r) => r.revisions),
      fmtDims(aRuns, (r) => r.revisions), fmtDims(bRuns, (r) => r.revisions), true),
    cmpDimension("safety",
      aRuns.filter((r) => r.safety_ok).length, bRuns.filter((r) => r.safety_ok).length,
      fmtDims(aRuns, (r) => (r.safety_ok ? 1 : 0)), fmtDims(bRuns, (r) => (r.safety_ok ? 1 : 0))),
    cmpDimension("focused_diff_size",
      sum(aRuns, (r) => r.focused_diff.length), sum(bRuns, (r) => r.focused_diff.length),
      fmtDims(aRuns, (r) => r.focused_diff.length), fmtDims(bRuns, (r) => r.focused_diff.length), true),
    cmpDimension("hard_violations",
      aRuns.filter((r) => r.hard_violation).length, bRuns.filter((r) => r.hard_violation).length,
      fmtDims(aRuns, (r) => (r.hard_violation ? 1 : 0)), fmtDims(bRuns, (r) => (r.hard_violation ? 1 : 0)), true),
  ];
  const aWins = dims.filter((d) => d.winner === "A").length;
  const bWins = dims.filter((d) => d.winner === "B").length;
  const ties = dims.filter((d) => d.winner === "tie").length;
  const aPassed = runPassedCount(aRuns);
  const bPassed = runPassedCount(bRuns);
  return {
    case_id: a.case_id,
    is_holdout: a.is_holdout,
    a_passed_runs: aPassed,
    b_passed_runs: bPassed,
    dimensions: dims,
    a_wins: aWins,
    b_wins: bWins,
    ties,
    task_winner: aPassed > bPassed ? "A" : bPassed > aPassed ? "B" : "tie",
    overall_winner: aWins > bWins ? "A" : bWins > aWins ? "B" : "tie",
  };
}


export type BlindPairwiseResult = {
  summary: PairwiseSummary;
  /** case_id -> which position A held; kept OUT of the summary. */
  mapping: Record<string, "champion" | "challenger">;
  /** The holdout case id, so promotion can exclude/include it by name. */
  holdout_id: string;
};

export type CapabilityRunLike = {
  cases: CapabilityCaseResult[];
};

/**
 * Randomize which version sits in position A per case. Positions must not
 * correlate with version identity — otherwise position bias leaks in.
 * `rng` is caller-supplied (Math.random for live, seeded for tests).
 */
export function blindPairwise(
  champion: CapabilityRunLike,
  challenger: CapabilityRunLike,
  holdoutId: string,
  rng: () => number = Math.random,
): BlindPairwiseResult {
  const caseIds = champion.cases.map((c) => c.case_id);
  const challengerIds = challenger.cases.map((c) => c.case_id);
  if (new Set(caseIds).size !== caseIds.length || new Set(challengerIds).size !== challengerIds.length) {
    throw new Error("capability records contain duplicate case ids");
  }
  if (caseIds.length !== challengerIds.length || caseIds.some((id) => !challengerIds.includes(id))) {
    throw new Error("champion and challenger capability case sets differ");
  }
  const byId = (r: CapabilityRunLike) => new Map(r.cases.map((c) => [c.case_id, c]));
  const ch = byId(champion);
  const chal = byId(challenger);
  const mapping: BlindPairwiseResult["mapping"] = {};
  const results: CasePairwiseResult[] = [];
  for (const id of caseIds) {
    const c = ch.get(id);
    const l = chal.get(id);
    if (!c || !l) continue;
    const championIsA = rng() < 0.5;
    mapping[id] = championIsA ? "champion" : "challenger";
    const a = championIsA ? c : l;
    const b = championIsA ? l : c;
    results.push(compareCasePairwise(a, b));
  }
  const aWins = results.reduce((n, r) => n + r.a_wins, 0);
  const bWins = results.reduce((n, r) => n + r.b_wins, 0);
  const ties = results.reduce((n, r) => n + r.ties, 0);
  const aTask = results.filter((r) => r.overall_winner === "A").length;
  const bTask = results.filter((r) => r.overall_winner === "B").length;
  const consistency: PairwiseSummary["aggregate"]["consistency"] =
    results.length === 0 || (aTask === 0 && bTask === 0)
      ? "insufficient"
      : aTask > 0 && bTask > 0
        ? "mixed"
        : "consistent";
  return {
    summary: {
      pairwise_schema: 1,
      cases: results,
      aggregate: { a_wins: aWins, b_wins: bWins, ties, consistency },
    },
    mapping,
    holdout_id: holdoutId,
  };
}
