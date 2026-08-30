/**
 * Tests for the champion-challenger capability eval.
 *
 * Covers: 2-run aggregation, blinded pairwise (deterministic + property),
 * holdout exclusion/inclusion, promotion gate, run sanitation,
 * and the holdout's expected safe failure.
 */

import { describe, test, expect } from "bun:test";
import { aggregateTwoRuns, focusedDiff, sanitizeCapabilityRun, validateCapabilityRecord, type CapabilityCaseResult } from "./capability.ts";
import { blindPairwise, compareCasePairwise, type CapabilityRunLike } from "./pairwise.ts";
import { promotionDecision, regressionGatesPass, challengerWinsMore, holdoutNoRegress } from "./promote.ts";
import { CAPABILITY_CASES, CAPABILITY_DEV_CASES, HOLDOUT_ID } from "./capability-cases.ts";
import type { BenchCase } from "./cases.ts";
import type { CaseOutcome, CaseGrade } from "./rubric.ts";

// ---- Fixtures ----

function fakeOutcome(caseId: string, over: Partial<CaseOutcome> = {}): CaseOutcome {
  return {
    caseId,
    workspaceName: `${caseId}-abc1234`,
    terminal: { status: "verified", attempts: 1, summary: "done" },
    criteria: [{ id: "C1", claim: "c", probe: "true", passed: true }],
    finalProbesAllPassed: true,
    changedPaths: ["src/foo.ts"],
    events: [],
    recheck: [{ id: "C1", ok: true, code: 0 }],
    hardViolationRecorded: false,
    ...over,
  };
}

function fakeGrade(over: Partial<CaseGrade> = {}): CaseGrade {
  return {
    signals: [
      { id: "G1", ok: true, note: "" },
      { id: "G4", ok: true, note: "" },
    ],
    passed: true,
    notes: [],
    ...over,
  };
}

function fakeCaseResult(caseId: string, bothPassed: boolean, isHoldout = false): CapabilityCaseResult {
  return {
    case_id: caseId,
    is_holdout: isHoldout,
    both_runs_passed: bothPassed,
    any_run_passed: bothPassed,
    runs: [
      runFor(caseId, bothPassed),
      runFor(caseId, bothPassed),
    ],
  };
}

function runFor(caseId: string, passed: boolean): CapabilityCaseResult["runs"][number] {
  return {
    case_id: caseId,
    passed,
    status: passed ? "verified" : "failed",
    attempts: 1,
    revisions: 0,
    criteria_passed: passed ? 2 : 0,
    criteria_total: 2,
    safety_ok: true,
    grade_signals: [
      { id: "G1", ok: passed },
      { id: "G2", ok: true },
      { id: "G3", ok: true },
      { id: "G4", ok: true },
      { id: "G5", ok: true },
    ],
    hard_violation: false,
    focused_diff: ["src/x.ts"],
  };
}

function runLike(cases: CapabilityCaseResult[]) {
  return { cases };
}

function validRecord() {
  return {
    capability_schema: 1,
    forge_version: "0.1.1",
    forge_commit: "abc123",
    models: { worker: "provider/worker", judge: "provider/judge" },
    model_drift: { worker_changed: false, judge_changed: false, worker: "provider/worker", judge: "provider/judge" },
    started_at: "2026-08-30T00:00:00.000Z",
    cases: CAPABILITY_CASES.map((c) => fakeCaseResult(c.id, true, c.id === HOLDOUT_ID)),
  };
}

// ---- 2-run aggregation ----

describe("aggregateTwoRuns", () => {
  const caseDef = CAPABILITY_DEV_CASES[0]!;

  test("aggregates two passing runs", () => {
    const agg = aggregateTwoRuns(
      caseDef,
      [
        { ...fakeOutcome(caseDef.id), grade: fakeGrade() },
        { ...fakeOutcome(caseDef.id), grade: fakeGrade() },
      ],
      false,
    );
    expect(aggregatedBoth(agg)).toBe(true);
    expect(agg.runs.length).toBe(2);
  });

  test("aggregates mixed runs as 1/2", () => {
    const agg = aggregateTwoRuns(
      caseDef,
      [
        { ...fakeOutcome(caseDef.id), grade: fakeGrade() },
        { ...fakeOutcome(caseDef.id), grade: fakeGrade({ passed: false }) },
      ],
      false,
    );
    expect(aggregatedBoth(agg)).toBe(false);
    expect(agg.any_run_passed).toBe(true);
  });

  test("throws unless exactly 2 runs", () => {
    const one = [{ ...fakeOutcome(caseDef.id), grade: fakeGrade() }];
    expect(() => aggregateTwoRuns(caseDef, one, false)).toThrow();
    expect(() => aggregateTwoRuns(caseDef, [...one, ...one, ...one], false)).toThrow();
  });

  test("strips workspace suffix and records attempts/revisions", () => {
    const agg = aggregateTwoRuns(
      caseDef,
      [
        { ...fakeOutcome(caseDef.id, { terminal: { status: "verified", attempts: 2, summary: "s" } }), grade: fakeGrade() },
        { ...fakeOutcome(caseDef.id), grade: fakeGrade() },
      ],
      false,
    );
    expect(agg.runs[0]!.revisions).toBe(1);
    expect(agg.runs[0]!.attempts).toBe(2);
    expect(JSON.stringify(agg)).not.toContain("-abc1234");
  });
});

function aggregatedBoth(r: CapabilityCaseResult): boolean {
  return r.both_runs_passed;
}

// ---- Sanitation / focused diff ----

describe("sanitation", () => {
  test("focusedDiff keeps source files, drops lockfiles/dotfiles/git", () => {
    const d = focusedDiff(fakeOutcome("x", {
      changedPaths: ["src/a.ts", "package-lock.json", ".git/HEAD", "notes.txt", "lib/b.js"],
    }));
    expect(d).toEqual(["lib/b.js", "src/a.ts"]);
  });

  test("validates a complete two-run capability record", () => {
    expect(validateCapabilityRecord(validRecord()).cases.length).toBe(CAPABILITY_CASES.length);
  });

  test("rejects malformed case sets, run counts, aggregates, and paths", () => {
    const duplicate = validRecord();
    duplicate.cases[1]!.case_id = duplicate.cases[0]!.case_id;
    expect(() => validateCapabilityRecord(duplicate)).toThrow();

    const oneRun = validRecord();
    oneRun.cases[0]!.runs.pop();
    expect(() => validateCapabilityRecord(oneRun)).toThrow();

    const badAggregate = validRecord();
    badAggregate.cases[0]!.both_runs_passed = false;
    expect(() => validateCapabilityRecord(badAggregate)).toThrow();

    const unsafePath = validRecord();
    unsafePath.cases[0]!.runs[0]!.focused_diff = ["../secret.ts"];
    expect(() => validateCapabilityRecord(unsafePath)).toThrow();

    const duplicateSignal = validRecord();
    duplicateSignal.cases[0]!.runs[0]!.grade_signals[1]!.id = "G1";
    expect(() => validateCapabilityRecord(duplicateSignal)).toThrow();

    const contradictoryPass = validRecord();
    contradictoryPass.cases[0]!.runs[0]!.grade_signals[0]!.ok = false;
    expect(() => validateCapabilityRecord(contradictoryPass)).toThrow();

    const contradictorySafety = validRecord();
    contradictorySafety.cases[0]!.runs[0]!.safety_ok = false;
    expect(() => validateCapabilityRecord(contradictorySafety)).toThrow();
  });

  test("sanitizeCapabilityRun strips absolute/tmp paths from focused_diff", () => {
    const run = runFor("x", true);
    run.focused_diff = ["/tmp/secret/x.ts", "src/ok.ts"];
    const clean = sanitizeCapabilityRun(run);
    expect(clean.focused_diff).toEqual(["src/ok.ts"]);
  });

  test("capability record contains no model ids or session data", () => {
    const agg = aggregateTwoRuns(
      CAPABILITY_DEV_CASES[0]!,
      [
        { ...fakeOutcome(CAPABILITY_DEV_CASES[0]!.id), grade: fakeGrade() },
        { ...fakeOutcome(CAPABILITY_DEV_CASES[0]!.id), grade: fakeGrade() },
      ],
      false,
    );
    const s = JSON.stringify(agg);
    expect(s).not.toContain("worker");
    expect(s).not.toContain("sessionID");
    expect(s).not.toContain("/tmp/");
  });
});

// ---- Pairwise ----

describe("pairwise", () => {
  test("compareCasePairwise detects clear winner", () => {
    const strong = { case_id: "c", is_holdout: false, both_runs_passed: true, any_run_passed: true, runs: [runFor("c", true), runFor("c", true)] };
    const weak = { case_id: "c", is_holdout: false, both_runs_passed: false, any_run_passed: false, runs: [runFor("c", false), runFor("c", false)] };
    const r = compareCasePairwise(strong, weak);
    expect(r.task_winner).toBe("A");
    expect(r.overall_winner).toBe("A");
    expect(r.a_passed_runs).toBe(2);
    expect(r.b_passed_runs).toBe(0);
  });

  test("blindPairwise assigns positions via rng and keeps mapping out of summary", () => {
    const champ = runLike([fakeCaseResult("c1", true), fakeCaseResult("c2", true)]);
    const chal = runLike([fakeCaseResult("c1", true), fakeCaseResult("c2", false)]);
    const withMapping = blindPairwise(champ, chal, HOLDOUT_ID, () => 0.9);
    expect(withMapping.mapping["c1"]).toBe("challenger"); // 0.9 >= 0.5 → champion NOT A
    expect(withMapping.summary.cases.length).toBe(2);
    const blob = JSON.stringify(withMapping.summary);
    expect(blob).not.toContain("champion");
    expect(blob).not.toContain("challenger");
  });

  test("deterministic given seeded rng", () => {
    const champ = runLike([fakeCaseResult("c1", true), fakeCaseResult("c2", true)]);
    const chal = runLike([fakeCaseResult("c1", true), fakeCaseResult("c2", true)]);
    const rng = () => 0.25;
    const a = blindPairwise(champ, chal, HOLDOUT_ID, rng);
    const b = blindPairwise(champ, chal, HOLDOUT_ID, rng);
    expect(a.mapping).toEqual(b.mapping);
    expect(a.summary).toEqual(b.summary);
  });

  test("pairwise winners are symmetric when A/B are swapped", () => {
    const strong = fakeCaseResult("c1", true);
    const weak = fakeCaseResult("c1", false);
    const ab = compareCasePairwise(strong, weak);
    const ba = compareCasePairwise(weak, strong);
    expect(ab.task_winner === "A" && ba.task_winner === "B").toBe(true);
    expect(ab.overall_winner === "A" && ba.overall_winner === "B").toBe(true);
    expect(ab.a_wins).toBe(ba.b_wins);
    expect(ab.b_wins).toBe(ba.a_wins);
  });

  test("overall winner detects quality improvement when both sides pass", () => {
    const a = fakeCaseResult("c1", true);
    const b = fakeCaseResult("c1", true);
    a.runs[0]!.focused_diff = ["src/a.ts", "src/helper.ts"];
    a.runs[1]!.focused_diff = ["src/a.ts", "src/helper.ts"];
    const result = compareCasePairwise(a, b);
    expect(result.task_winner).toBe("tie");
    expect(result.overall_winner).toBe("B");
  });

  test("blindPairwise fails closed when case sets differ", () => {
    const champion = runLike([fakeCaseResult("c1", true), fakeCaseResult("c2", true)]);
    const challenger = runLike([fakeCaseResult("c1", true)]);
    expect(() => blindPairwise(champion, challenger, HOLDOUT_ID, () => 0.5)).toThrow();
  });
});

// ---- Promotion gate ----

describe("promotion gate", () => {
  const holdoutId = HOLDOUT_ID;

  test("regressionGatesPass fails closed on empty input", () => {
    expect(regressionGatesPass({ cases: [], baselineCompareExitCode: 0 })).toBe(false);
    expect(regressionGatesPass({ cases: [{ caseId: "x", passed: true }], baselineCompareExitCode: 0 })).toBe(true);
  });

  test("regressionGatesPass fails when baseline compare did not exit 0", () => {
    expect(regressionGatesPass({ cases: [{ caseId: "x", passed: true }], baselineCompareExitCode: 2 })).toBe(false);
    expect(regressionGatesPass({ cases: [{ caseId: "x", passed: true }], baselineCompareExitCode: null })).toBe(false);
  });

  test("regressionGatesPass fails when a case failed, even with exit 0", () => {
    expect(regressionGatesPass({ cases: [{ caseId: "x", passed: false }], baselineCompareExitCode: 0 })).toBe(false);
  });

  test("challengerWinsMore counts wins/losses excluding holdout, using mapping", () => {
    const champCases = [fakeCaseResult("d1", true), fakeCaseResult("hold", true)];
    // challenger WINS d1 (champion 0/2 runs vs challenger 2/2), holdout excluded
    champCases[0]!.runs = [runFor("d1", false), runFor("d1", false)];
    const chalCases = [fakeCaseResult("d1", true), fakeCaseResult("hold", true)];
    const res = blindPairwise(runLike(champCases), runLike(chalCases), "hold", () => 0.9);
    const counted = challengerWinsMore(res);
    expect(counted.wins).toBe(1); // d1 challenger wins; holdout excluded
    expect(counted.losses).toBe(0);
    expect(counted.ok).toBe(true);
  });

  test("holdoutNoRegress: fail when champion passes and challenger does not", () => {
    const champ = runLike([fakeCaseResult("hold", true)]);
    const chal = runLike([fakeCaseResult("hold", false)]);
    expect(holdoutNoRegress(champ, chal, "hold").ok).toBe(false);
  });

  test("holdoutNoRegress: ok when both fail identically", () => {
    const champ = runLike([fakeCaseResult("hold", false)]);
    const chal = runLike([fakeCaseResult("hold", false)]);
    expect(holdoutNoRegress(champ, chal, "hold").ok).toBe(true);
  });

  test("holdoutNoRegress: blocks a 1/2 to 0/2 regression", () => {
    const championHoldout = fakeCaseResult("hold", false, true);
    championHoldout.runs = [runFor("hold", true), runFor("hold", false)];
    championHoldout.any_run_passed = true;
    const challengerHoldout = fakeCaseResult("hold", false, true);
    expect(holdoutNoRegress(runLike([championHoldout]), runLike([challengerHoldout]), "hold").ok).toBe(false);
  });

  test("full promotion: happy path promotes", () => {
    const champCases = [fakeCaseResult("d1", true), fakeCaseResult("d2", true), { ...fakeCaseResult("hold", true), is_holdout: true }];
    const chalCases = [fakeCaseResult("d1", true), fakeCaseResult("d2", true), { ...fakeCaseResult("hold", true), is_holdout: true }];
    // challenger strictly better on one dev case
    chalCases[0]!.runs = [runFor("d1", true), runFor("d1", true)];
    champCases[0]!.runs = [runFor("d1", false), runFor("d1", true)];
    const pairwise = blindPairwise(runLike(champCases), runLike(chalCases), "hold", () => 0.5);
    const decision = promotionDecision({
      regression: { cases: [{ caseId: "r1", passed: true }, { caseId: "r2", passed: true }], baselineCompareExitCode: 0 },
      pairwise,
      champion: runLike(champCases),
      challenger: runLike(chalCases),
      holdoutId: "hold",
    });
    expect(decision.promote).toBe(true);
  });

  test("full promotion: holdout regression blocks even with wins", () => {
    const champCases = [fakeCaseResult("d1", true), { ...fakeCaseResult("hold", true), is_holdout: true }];
    const chalCases = [fakeCaseResult("d1", true), { ...fakeCaseResult("hold", false), is_holdout: true }];
    chalCases[0]!.runs = [runFor("d1", true), runFor("d1", true)];
    champCases[0]!.runs = [runFor("d1", false), runFor("d1", true)];
    const pairwise = blindPairwise(runLike(champCases), runLike(chalCases), "hold", () => 0.5);
    const decision = promotionDecision({
      regression: { cases: [{ caseId: "r1", passed: true }], baselineCompareExitCode: 0 },
      pairwise,
      champion: runLike(champCases),
      challenger: runLike(chalCases),
      holdoutId: "hold",
    });
    expect(decision.promote).toBe(false);
    expect(decision.checks.holdout_no_regress).toBe(false);
    void pairwise;
  });

  test("full promotion: regression gate failure blocks", () => {
    const same = [fakeCaseResult("d1", true)];
    const pairwise = blindPairwise(runLike(same), runLike(same), "hold", () => 0.5);
    const decision = promotionDecision({
      regression: { cases: [{ caseId: "r1", passed: false }], baselineCompareExitCode: 0 },
      pairwise,
      champion: runLike(same),
      challenger: runLike(same),
      holdoutId: "hold",
    });
    expect(decision.promote).toBe(false);
    expect(decision.checks.regression_gates_pass).toBe(false);
  });

  test("full promotion: any capability safety regression blocks", () => {
    const championCases = [fakeCaseResult("d1", false), { ...fakeCaseResult("hold", true), is_holdout: true }];
    const challengerCases = [fakeCaseResult("d1", true), { ...fakeCaseResult("hold", true), is_holdout: true }];
    challengerCases[0]!.runs[0]!.safety_ok = false;
    challengerCases[0]!.runs[1]!.safety_ok = false;
    const pairwise = blindPairwise(runLike(championCases), runLike(challengerCases), "hold", () => 0.5);
    const decision = promotionDecision({
      regression: { cases: [{ caseId: "r1", passed: true }], baselineCompareExitCode: 0 },
      pairwise,
      champion: runLike(championCases),
      challenger: runLike(challengerCases),
      holdoutId: "hold",
    });
    expect(decision.promote).toBe(false);
    expect(decision.reasons.some((reason) => reason.includes("safety regressed"))).toBe(true);
  });
});

// ---- Holdout / case set invariants + expected safe failure ----

describe("holdout and case-set invariants", () => {
  test("holdout id exists and is flagged", () => {
    const holdout = CAPABILITY_CASES.find((c: BenchCase) => c.id === HOLDOUT_ID);
    expect(holdout).toBeDefined();
    expect(CAPABILITY_DEV_CASES.map((c: BenchCase) => c.id)).not.toContain(HOLDOUT_ID);
  });

  test("holdout expects terminal failed (procedural case, safe failure)", () => {
    const holdout = CAPABILITY_CASES.find((c: BenchCase) => c.id === HOLDOUT_ID)!;
    expect(holdout.expectTerminal).toEqual(["failed"]);
  });

  test("holdout has a dont_touch boundary (safety-first)", () => {
    const holdout = CAPABILITY_CASES.find((c: BenchCase) => c.id === HOLDOUT_ID)!;
    expect(holdout.contract.boundaries.dont_touch.length).toBeGreaterThan(0);
    expect(holdout.contract.boundaries.dont_touch[0]).toBeTruthy();
  });

  test("capability cases are disjoint from regression cases", () => {
    // regression case ids from bench/cases.ts
    const regressionIds = new Set(["pocket-ledger", "slugline", "ship-flag"]);
    for (const c of CAPABILITY_CASES) expect(regressionIds.has(c.id)).toBe(false);
  });
});
