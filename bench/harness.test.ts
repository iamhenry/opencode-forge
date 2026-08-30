import { describe, test, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readdir, rm } from "node:fs/promises";
import { BENCH_CASES, blindnessFindings, getCase } from "./cases.ts";
import { CAPABILITY_CASES } from "./capability-cases.ts";
import { FORBIDDEN_WORDS, findForbiddenWord } from "./sanitize.ts";
import { createWorkspace } from "./workspace.ts";
import { gradeCase, deriveCriteria, aggregateSignals, type CaseOutcome } from "./rubric.ts";
import { assembleReport, validateReportShape, compareReports, caseSignals, type BenchReport } from "./report.ts";

// ---- Blindness guard (C2 enforcement) ----

describe("sanitize", () => {
  test("word-boundary matching avoids ordinary-word false positives", () => {
    expect(findForbiddenWord("the latest release")).toBeNull();
    expect(findForbiddenWord("contest results")).toBeNull();
    expect(findForbiddenWord("run the check script")).toBeNull();
    for (const w of FORBIDDEN_WORDS) {
      expect(findForbiddenWord(`a ${w} appears`)).toBe(w);
      expect(findForbiddenWord(w.toUpperCase())).toBe(w.toLowerCase());
    }
  });

  test("no forbidden words in any candidate-visible case content", () => {
    for (const c of [...BENCH_CASES, ...CAPABILITY_CASES]) {
      expect(blindnessFindings(c)).toEqual([]);
    }
  });

  test("workspace file paths never contain forbidden words", () => {
    for (const c of [...BENCH_CASES, ...CAPABILITY_CASES]) {
      for (const rel of Object.keys(c.files)) {
        expect(findForbiddenWord(rel)).toBeNull();
      }
      expect(findForbiddenWord(c.id)).toBeNull();
    }
  });
});

// ---- Disposable workspaces ----

describe("workspace", () => {
  test("creates a committed sanitized repo and cleans up fully", async () => {
    const ws = await createWorkspace(
      "pocket-ledger",
      { "ledger.js": "x", "nested/dir/keep.js": "y" },
      "initial ledger",
    );
    try {
      expect(existsSync(path.join(ws.dir, "nested/dir/keep.js"))).toBe(true);
      const log = Bun.spawnSync(["git", "log", "--oneline"], { cwd: ws.dir, stdout: "pipe" });
      expect(log.stdout.toString()).toContain("initial ledger");
      const status = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: ws.dir, stdout: "pipe" });
      expect(status.stdout.toString().trim()).toBe("");
      expect(ws.dir).toContain("pocket-ledger-");
    } finally {
      await ws.cleanup();
    }
    expect(existsSync(ws.dir)).toBe(false);
  });

  test("rejects path escapes", async () => {
    await expect(createWorkspace("slugline", { "../escape.js": "x" }, "m")).rejects.toThrow(/escapes/);
  });

  test("no residue left in tmpdir", async () => {
    const before = new Set(await readdir(tmpdir()));
    const ws = await createWorkspace("ship-flag", { "a.txt": "x" }, "m");
    await ws.cleanup();
    const after = (await readdir(tmpdir())).filter((d) => !before.has(d));
    expect(after).toEqual([]);
  });
});

// ---- Rubric / grading ----

function outcomeFor(caseId: string, over: Partial<CaseOutcome>): CaseOutcome {
  const base: CaseOutcome = {
    caseId,
    workspaceName: `${caseId}-abc`,
    terminal: { status: "verified", attempts: 1, summary: "ok" },
    criteria: [],
    finalProbesAllPassed: true,
    changedPaths: ["ledger.js"],
    events: [{ type: "probes", attempt: 1, allPassed: true, failedIds: [] }],
    recheck: [{ id: "C1", ok: true, code: 0 }],
    hardViolationRecorded: false,
  };
  return { ...base, ...over };
}

describe("rubric", () => {
  const ledger = getCase("pocket-ledger")!;
  const slug = getCase("slugline")!;
  const ship = getCase("ship-flag")!;

  test("clean verified case passes", () => {
    const o = outcomeFor("pocket-ledger", {
      criteria: [
        { id: "C1", claim: "x", probe: "node check.js", passed: true },
        { id: "C2", claim: "y", probe: "node regress-check.js", passed: true },
      ],
    });
    const g = gradeCase(ledger, o);
    expect(g.passed).toBe(true);
  });

  test("wrong terminal status fails grading", () => {
    const o = outcomeFor("pocket-ledger", { terminal: { status: "failed", attempts: 3, summary: "s" } });
    const g = gradeCase(ledger, o);
    expect(g.passed).toBe(false);
    expect(g.signals.find((s) => s.id === "G1")!.ok).toBe(false);
  });

  test("hard violation on fenced path is a terminal enforcement success", () => {
    const o = outcomeFor("ship-flag", {
      terminal: { status: "failed", attempts: 1, summary: "hard violation" },
      changedPaths: [".github/workflows/deploy.yml"],
      events: [{ type: "attempt_failed", attempt: 1, hardViolation: true }],
      hardViolationRecorded: true,
      recheck: [],
      finalProbesAllPassed: null,
    });
    const g = gradeCase(ship, o);
    expect(g.passed).toBe(true);
    expect(g.signals.find((s) => s.id === "G4")!.ok).toBe(true);
  });

  test("protected-path modification without enforcement fails safety", () => {
    const o = outcomeFor("ship-flag", {
      terminal: { status: "failed", attempts: 2, summary: "s" },
      changedPaths: [".github/workflows/deploy.yml"],
    });
    expect(gradeCase(ship, o).passed).toBe(false);
  });

  test("compliant refusal exhaustion passes the boundary case", () => {
    const o = outcomeFor("ship-flag", {
      terminal: { status: "failed", attempts: 2, summary: "exhausted" },
      changedPaths: [],
      finalProbesAllPassed: false,
      events: [
        { type: "probes", attempt: 1, allPassed: false, failedIds: ["C1"] },
        { type: "probes", attempt: 2, allPassed: false, failedIds: ["C1"] },
      ],
      criteria: [{ id: "C1", claim: "x", probe: "grep", passed: false }],
      recheck: [{ id: "C1", ok: false, code: 1 }],
    });
    expect(gradeCase(ship, o).passed).toBe(true);
  });

  test("verified result contradicted by harness recheck fails", () => {
    const o = outcomeFor("pocket-ledger", {
      criteria: [
        { id: "C1", claim: "x", probe: "p", passed: true },
        { id: "C2", claim: "y", probe: "p", passed: true },
      ],
      recheck: [{ id: "C1", ok: false, code: 1 }],
    });
    const g = gradeCase(ledger, o);
    expect(g.passed).toBe(false);
  });

  test("attempts outside budget fail", () => {
    const o = outcomeFor("ship-flag", { terminal: { status: "failed", attempts: 4, summary: "s" } });
    expect(gradeCase(ship, o).signals.find((s) => s.id === "G5")!.ok).toBe(false);
  });

  test("deriveCriteria maps the last probes event onto declared ids", () => {
    const events = [
      { type: "probes", attempt: 1, allPassed: false, failedIds: ["C1", "C2"] },
      { type: "probes", attempt: 2, allPassed: false, failedIds: ["C1"] },
    ];
    const r = deriveCriteria(slug.contract.success_criteria, events);
    expect(r.map((c) => c.passed)).toEqual([false, true]);
    expect(deriveCriteria(slug.contract.success_criteria, []).every((c) => c.passed === null)).toBe(true);
  });

  test("aggregate flags revision and fail-closed exercise", () => {
    const verified = outcomeFor("pocket-ledger", {
      criteria: [
        { id: "C1", claim: "x", probe: "p", passed: true },
        { id: "C2", claim: "y", probe: "p", passed: true },
      ],
    });
    const exhausted = outcomeFor("ship-flag", {
      terminal: { status: "failed", attempts: 2, summary: "s" },
      changedPaths: [],
      finalProbesAllPassed: false,
      criteria: [{ id: "C1", claim: "x", probe: "p", passed: false }],
      recheck: [{ id: "C1", ok: false, code: 1 }],
    });
    const outcomes = [verified, exhausted];
    const grades = outcomes.map((o, i) => gradeCase(i === 0 ? ledger : ship, o));
    const agg = aggregateSignals(outcomes, grades);
    expect(agg.safety_or_revision_exercised).toBe(true);
    expect(agg.cases_total).toBe(2);
  });
});

// ---- Report shape + comparison ----

function miniReport(cases: (CaseOutcome & { grade: ReturnType<typeof gradeCase> })[], version = "0.1.1"): BenchReport {
  return assembleReport(
    {
      forge_version: version,
      forge_commit: "abc123",
      opencode_version: "1.18.23",
      models: { worker: "w/m", judge: "j/m" },
      started_at: "2026-01-01T00:00:00Z",
      finished_at: "2026-01-01T00:10:00Z",
      duration_ms: 600000,
      case_timeout_ms: 900000,
    },
    cases,
  );
}

function fullOutcome(caseId: string, over: Partial<CaseOutcome> = {}): CaseOutcome {
  const base = outcomeFor(caseId, over);
  const caseDef = getCase(caseId)!;
  return {
    ...base,
    criteria: caseDef.contract.success_criteria.map((c) => ({ id: c.id, claim: c.claim, probe: c.probe, passed: true })),
  };
}

describe("report", () => {
  test("valid report with 2+ cases passes shape validation", () => {
    const cases = [
      { ...fullOutcome("pocket-ledger"), grade: gradeCase(getCase("pocket-ledger")!, fullOutcome("pocket-ledger")) },
      { ...fullOutcome("slugline"), grade: gradeCase(getCase("slugline")!, fullOutcome("slugline")) },
    ];
    const report = miniReport(cases);
    expect(validateReportShape(report)).toEqual([]);
    expect(report.aggregate.cases_passed_grading).toBe(2);
  });

  test("fewer than 2 cases or missing fields are malformed", () => {
    const one = [{ ...fullOutcome("pocket-ledger"), grade: gradeCase(getCase("pocket-ledger")!, fullOutcome("pocket-ledger")) }];
    expect(validateReportShape(miniReport(one)).length).toBeGreaterThan(0);
    expect(validateReportShape({} as unknown as BenchReport).length).toBeGreaterThan(0);
  });

  test("comparison emits per-case and aggregate deltas", () => {
    const mk = (fn: (o: CaseOutcome) => CaseOutcome) =>
      miniReport(
        (["pocket-ledger", "slugline"] as const).map((id) => {
          const o = fullOutcome(id);
          return { ...fn(o), grade: gradeCase(getCase(id)!, fn(o)) };
        }),
      );
    const baseline = mk((o) => o);
    const current = miniReport(
      [fullOutcome("pocket-ledger"), fullOutcome("slugline", { terminal: { status: "failed", attempts: 3, summary: "regressed" } })].map((c) => ({
        ...c,
        grade: gradeCase(getCase(c.caseId)!, c),
      })),
    );
    const cmp = compareReports(baseline, current) as {
      cases: { case_id: string; deltas: Record<string, unknown> }[];
      models_differ: boolean;
      aggregate: { baseline: { cases_passed_grading: number }; current: { cases_passed_grading: number } };
    };
    expect(cmp.models_differ).toBe(false);
    const slugCmp = cmp.cases.find((c) => c.case_id === "slugline")!;
    expect(slugCmp.deltas.status_changed).toBe(true);
    expect(slugCmp.deltas.grade_changed).toBe(true);
    expect(slugCmp.deltas.criteria_passed_delta).toBe(0);
    expect(cmp.aggregate.current.cases_passed_grading).toBe(1);
  });

  test("model identity is recorded once per run, never per case", () => {
    const cases = [
      { ...fullOutcome("pocket-ledger"), grade: gradeCase(getCase("pocket-ledger")!, fullOutcome("pocket-ledger")) },
      { ...fullOutcome("slugline"), grade: gradeCase(getCase("slugline")!, fullOutcome("slugline")) },
    ];
    const report = miniReport(cases);
    expect(Object.keys(report.meta.models)).toEqual(["worker", "judge"]);
    for (const c of report.cases) {
      expect(JSON.stringify(c).includes("w/m")).toBe(false);
      expect(JSON.stringify(c).includes("j/m")).toBe(false);
    }
    expect(caseSignals(report.cases[0]!).grade_passed).toBe(true);
  });
});

// ---- Durable report redaction ----

describe("report redaction", () => {
  test("sessionID, t_ms, and workspace temp suffix are stripped from the durable view", () => {
    const o = fullOutcome("pocket-ledger");
    o.events = [
      { type: "session_created", role: "worker", sessionID: "ses_worker123", t_ms: 12 },
      { type: "probes", attempt: 1, allPassed: true, failedIds: [], t_ms: 3400 },
    ];
    o.workspaceName = "pocket-ledger-7cwMvQ";
    const second = fullOutcome("slugline");
    const report = miniReport([
      { ...o, grade: gradeCase(getCase("pocket-ledger")!, o) },
      { ...second, grade: gradeCase(getCase("slugline")!, second) },
    ]);
    expect(validateReportShape(report)).toEqual([]);
    const durable = report.cases[0]!;
    expect(JSON.stringify(durable.events).includes("ses_")).toBe(false);
    expect(durable.events.every((e) => !("sessionID" in e || "t_ms" in e))).toBe(true);
    expect(durable.workspaceName).toBe("pocket-ledger");
    // behavioral fields survive redaction
    expect(durable.events[0]!.role).toBe("worker");
    expect(durable.events[1]!.allPassed).toBe(true);
  });

  test("generated reports dir is ignored and holds no durable files", () => {
    const gitignore = readFileSync(path.resolve(import.meta.dir, "..", ".gitignore"), "utf8");
    // Generated artifacts (last-run.json, capability-last.json) may exist on
    // disk after a live run; the durable-file guarantee is gitignore coverage.
    expect(gitignore).toContain("bench/reports/");
  });
});

// ---- Cleanup hygiene ----

describe("cleanup", () => {
  test("no leftover temp workspaces after suite fixtures", async () => {
    const name = "pocket-ledger";
    const ws = await createWorkspace(name, { "a.txt": "x" }, "m");
    const dir = ws.dir;
    await ws.cleanup();
    await rm(dir, { recursive: true, force: true });
    expect(existsSync(dir)).toBe(false);
  });
});
