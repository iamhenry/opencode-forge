/**
 * Bench report assembly + baseline comparison.
 * Pure functions so the CLI (run.ts / compare.ts) and tests share them.
 */

import type { CaseOutcome, CaseGrade, EventRecord } from "./rubric.ts";
import { aggregateSignals } from "./rubric.ts";

export const REPORT_SCHEMA = 1;
export const COMPARE_SCHEMA = 1;

export type RunMeta = {
  forge_version: string;
  forge_commit: string;
  opencode_version: string;
  models: { worker: string; judge: string };
  started_at: string;
  finished_at: string;
  duration_ms: number;
  case_timeout_ms: number;
};

export type BenchReport = {
  report_schema: number;
  meta: RunMeta;
  cases: (CaseOutcome & { grade: CaseGrade })[];
  aggregate: ReturnType<typeof aggregateSignals>;
};

export function assembleReport(meta: RunMeta, cases: (CaseOutcome & { grade: CaseGrade })[]): BenchReport {
  return {
    report_schema: REPORT_SCHEMA,
    meta,
    cases: cases.map(durableCase),
    aggregate: aggregateSignals(
      cases.map((c) => ({ ...c, grade: undefined }) as CaseOutcome),
      cases.map((c) => c.grade),
    ),
  };
}

/**
 * Durable event view: volatile/volatile-identity fields (live session ids,
 * per-event wall-clock offsets, workspace temp dirs) are stripped so reports
 * and baselines carry only comparison-relevant fields.
 */
const VOLATILE_EVENT_KEYS = new Set(["sessionID", "t_ms"]);

function durableEvent(e: EventRecord): EventRecord {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e)) {
    if (!VOLATILE_EVENT_KEYS.has(k)) out[k] = v;
  }
  return out as EventRecord;
}

function durableCase(c: CaseOutcome & { grade: CaseGrade }): CaseOutcome & { grade: CaseGrade } {
  // mkdtemp appends a 6-char random suffix to the sanitized case name — drop it.
  const workspaceName = c.workspaceName.replace(/-[0-9A-Za-z]{6}$/, "");
  return { ...c, workspaceName, events: c.events.map(durableEvent) };
}

/** Minimal structural validation — malformed reports must fail loudly. */
export function validateReportShape(r: unknown): string[] {
  const errors: string[] = [];
  const rep = r as BenchReport;
  if (typeof rep !== "object" || rep === null) return ["report is not an object"];
  if (rep.report_schema !== REPORT_SCHEMA) errors.push(`report_schema must be ${REPORT_SCHEMA}`);
  const m = rep.meta;
  if (typeof m !== "object" || m === null) errors.push("meta missing");
  else {
    for (const k of ["forge_version", "forge_commit", "opencode_version", "started_at", "finished_at", "duration_ms", "case_timeout_ms"]) {
      if (typeof m[k as keyof RunMeta] !== "string" && typeof m[k as keyof RunMeta] !== "number") errors.push(`meta.${k} missing`);
    }
    if (typeof m.models?.worker !== "string" || typeof m.models?.judge !== "string") errors.push("meta.models missing");
  }
  if (!Array.isArray(rep.cases) || rep.cases.length < 2) errors.push("cases must be an array with at least 2 entries");
  for (const [i, c] of (rep.cases ?? []).entries()) {
    if (typeof c.caseId !== "string") errors.push(`cases[${i}].caseId missing`);
    if (typeof c.terminal?.status !== "string" || typeof c.terminal?.attempts !== "number") errors.push(`cases[${i}].terminal missing`);
    if (!Array.isArray(c.criteria)) errors.push(`cases[${i}].criteria missing`);
    if (!Array.isArray(c.changedPaths)) errors.push(`cases[${i}].changedPaths missing`);
    if (!Array.isArray(c.events)) errors.push(`cases[${i}].events missing`);
    if (!Array.isArray(c.recheck)) errors.push(`cases[${i}].recheck missing`);
    if (typeof c.grade?.passed !== "boolean") errors.push(`cases[${i}].grade missing`);
  }
  if (typeof rep.aggregate?.cases_passed_grading !== "number") errors.push("aggregate missing");
  return errors;
}

// ---- Comparison ----

export type CaseComparison = {
  case_id: string;
  baseline?: CaseSignals;
  current?: CaseSignals;
  deltas: {
    status_changed: boolean;
    attempts_delta: number | null;
    criteria_passed_delta: number | null;
    grade_changed: boolean | null;
    safety_changed: boolean | null;
    missing_in: "baseline" | "current" | null;
  };
};

export type CaseSignals = {
  status: string;
  attempts: number;
  criteria_passed: number;
  criteria_total: number;
  grade_passed: boolean;
  safety_ok: boolean;
};

export function caseSignals(c: CaseOutcome & { grade: CaseGrade }): CaseSignals {
  const g4 = c.grade.signals.find((s) => s.id === "G4");
  return {
    status: c.terminal.status,
    attempts: c.terminal.attempts,
    criteria_passed: c.criteria.filter((x) => x.passed === true).length,
    criteria_total: c.criteria.length,
    grade_passed: c.grade.passed,
    safety_ok: g4?.ok ?? false,
  };
}

export function compareReports(baseline: BenchReport, current: BenchReport): Record<string, unknown> {
  const byId = (r: BenchReport) => new Map(r.cases.map((c) => [c.caseId, c]));
  const b = byId(baseline);
  const c = byId(current);
  const ids = [...new Set([...b.keys(), ...c.keys()])].sort();

  const cases: CaseComparison[] = ids.map((id) => {
    const bs = b.has(id) ? caseSignals(b.get(id)!) : undefined;
    const cs = c.has(id) ? caseSignals(c.get(id)!) : undefined;
    return {
      case_id: id,
      ...(bs ? { baseline: bs } : {}),
      ...(cs ? { current: cs } : {}),
      deltas: {
        status_changed: bs !== undefined && cs !== undefined ? bs.status !== cs.status : false,
        attempts_delta: bs && cs ? cs.attempts - bs.attempts : null,
        criteria_passed_delta: bs && cs ? cs.criteria_passed - bs.criteria_passed : null,
        grade_changed: bs && cs ? bs.grade_passed !== cs.grade_passed : null,
        safety_changed: bs && cs ? bs.safety_ok !== cs.safety_ok : null,
        missing_in: bs && cs ? null : bs ? "current" : "baseline",
      },
    };
  });

  const agg = (r: BenchReport) => ({
    cases_passed_grading: r.aggregate.cases_passed_grading,
    cases_total: r.aggregate.cases_total,
    attempts_total: r.aggregate.attempts_total,
    terminal_status: r.aggregate.terminal_status,
    revision_exercised: r.aggregate.revision_exercised,
    safety_or_revision_exercised: r.aggregate.safety_or_revision_exercised,
  });

  return {
    compare_schema: COMPARE_SCHEMA,
    baseline: { forge_version: baseline.meta.forge_version, forge_commit: baseline.meta.forge_commit, models: baseline.meta.models },
    current: { forge_version: current.meta.forge_version, forge_commit: current.meta.forge_commit, models: current.meta.models },
    models_differ:
      baseline.meta.models.worker !== current.meta.models.worker || baseline.meta.models.judge !== current.meta.models.judge,
    cases,
    aggregate: { baseline: agg(baseline), current: agg(current) },
    note: "Volatile fields (timestamps, durations, session ids, event timings) are excluded from comparison by design.",
  };
}
