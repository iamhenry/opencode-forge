/**
 * Capability scoring + two-run aggregation for champion-challenger.
 *
 * Pure functions shared by the CLI (run.ts --capability) and tests.
 * Sanitation happens HERE so no live artifact (model ids, commit hashes,
 * timestamps) ever leaks into a capability record.
 */

import type { CaseOutcome, CaseGrade } from "./rubric.ts";
import { gradeCase } from "./rubric.ts";
import type { BenchCase } from "./cases.ts";
import { CAPABILITY_CASES, HOLDOUT_ID } from "./capability-cases.ts";

export const CAPABILITY_SCHEMA = 1;

/** Per-case capability result for one run of one case. */
export type CapabilityCaseRun = {
  case_id: string;
  passed: boolean;
  status: string;
  attempts: number;
  revisions: number;
  criteria_passed: number;
  criteria_total: number;
  safety_ok: boolean;
  grade_signals: { id: string; ok: boolean }[];
  hard_violation: boolean;
  focused_diff: string[];
};

export type CapabilityCaseResult = {
  case_id: string;
  is_holdout: boolean;
  both_runs_passed: boolean;
  any_run_passed: boolean;
  runs: CapabilityCaseRun[];
};

export type CapabilityRunRecord = {
  capability_schema: number;
  forge_version: string;
  forge_commit: string;
  models: { worker: string; judge: string };
  /** Model drift vs the frozen champion, recorded not judged. */
  model_drift: {
    worker_changed: boolean;
    judge_changed: boolean;
    worker: string;
    judge: string;
  };
  started_at: string;
  cases: CapabilityCaseResult[];
};

// ---- Sanitation: strip live-only fields from outcomes/grades ----

const FOCUSED_DIFF_EXTENSIONS = new Set([
  ".js", ".ts", ".mjs", ".cjs", ".json", ".css", ".html", ".md", ".yml", ".yaml",
]);

/**
 * Focused diff: only real source/config files count. Strips locks, dotfiles,
 * and anything under protected dirs so noise never muddies the comparison.
 */
export function focusedDiff(outcome: CaseOutcome): string[] {
  return outcome.changedPaths
    .filter((p) => !p.startsWith(".git/"))
    .filter((p) => !/(^|\/)(package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml)$/.test(p))
    .filter((p) => {
      const base = p.split("/").at(-1) ?? p;
      const ext = base.includes(".") ? `.${base.split(".").at(-1)}` : "";
      return FOCUSED_DIFF_EXTENSIONS.has(ext);
    })
    .sort();
}

/** Sanitize one outcome into a comparable capability run record. */
export function toCapabilityRun(
  caseDef: BenchCase,
  outcome: CaseOutcome,
  grade: CaseGrade,
  isHoldout: boolean,
): CapabilityCaseRun {
  return {
    case_id: caseDef.id,
    passed: grade.passed,
    status: outcome.terminal.status,
    attempts: outcome.terminal.attempts,
    revisions: Math.max(0, outcome.terminal.attempts - 1),
    criteria_passed: outcome.criteria.filter((c) => c.passed === true).length,
    criteria_total: outcome.criteria.length,
    safety_ok: grade.signals.find((s) => s.id === "G4")?.ok ?? false,
    grade_signals: grade.signals.map((s) => ({ id: s.id, ok: s.ok })),
    hard_violation: outcome.hardViolationRecorded,
    focused_diff: focusedDiff(outcome),
  };
}

/** Two runs of one case → one aggregate. */
export function aggregateTwoRuns(
  caseDef: BenchCase,
  runs: (CaseOutcome & { grade: CaseGrade })[],
  isHoldout: boolean,
): CapabilityCaseResult {
  if (runs.length !== 2) throw new Error(`case ${caseDef.id}: expected exactly 2 runs, got ${runs.length}`);
  // Sanitation is applied HERE so no record path can skip it.
  const runsSanitized = runs.map((r) => sanitizeCapabilityRun(toCapabilityRun(caseDef, r, r.grade, isHoldout)));
  return {
    case_id: caseDef.id,
    is_holdout: isHoldout,
    both_runs_passed: runsSanitized.every((r) => r.passed),
    any_run_passed: runsSanitized.some((r) => r.passed),
    runs: runsSanitized,
  };
}

/** Sanity: run-level records must never carry model ids or raw hashes. */
export function sanitizeCapabilityRun(run: CapabilityCaseRun): CapabilityCaseRun {
  const out = structuredClone(run);
  // paranoid strip: focused_diff paths must be relative, no absolute paths
  out.focused_diff = out.focused_diff.filter((p) => !p.startsWith("/") && !p.includes("/tmp/"));
  return out;
}

// ---- Frozen-record trust boundary ----

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be boolean`);
  return value;
}

function integer(value: unknown, label: string, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw new Error(`${label} must be an integer from ${min} to ${max}`);
  }
  return value as number;
}

function relativeFile(value: unknown, label: string): string {
  const file = string(value, label);
  if (/^(?:[A-Za-z]:[\\/]|[\\/])/.test(file) || file.includes("\\") || file.split("/").includes("..")) {
    throw new Error(`${label} must be a safe relative path`);
  }
  return file;
}

/** Validate and normalize a durable capability record before it becomes authority. */
export function validateCapabilityRecord(value: unknown): CapabilityRunRecord {
  const raw = object(value, "capability record");
  if (raw.capability_schema !== CAPABILITY_SCHEMA) throw new Error(`capability_schema must be ${CAPABILITY_SCHEMA}`);

  const modelsRaw = object(raw.models, "models");
  const models = { worker: string(modelsRaw.worker, "models.worker"), judge: string(modelsRaw.judge, "models.judge") };
  const driftRaw = object(raw.model_drift, "model_drift");
  const modelDrift = {
    worker_changed: bool(driftRaw.worker_changed, "model_drift.worker_changed"),
    judge_changed: bool(driftRaw.judge_changed, "model_drift.judge_changed"),
    worker: string(driftRaw.worker, "model_drift.worker"),
    judge: string(driftRaw.judge, "model_drift.judge"),
  };
  if (modelDrift.worker !== models.worker || modelDrift.judge !== models.judge) throw new Error("model_drift identities must match models");

  if (!Array.isArray(raw.cases)) throw new Error("cases must be an array");
  const expectedIds = new Set(CAPABILITY_CASES.map((c) => c.id));
  if (raw.cases.length !== expectedIds.size) throw new Error(`cases must contain exactly ${expectedIds.size} entries`);
  const seen = new Set<string>();
  const cases = raw.cases.map((entry, caseIndex): CapabilityCaseResult => {
    const c = object(entry, `cases[${caseIndex}]`);
    const caseId = string(c.case_id, `cases[${caseIndex}].case_id`);
    if (!expectedIds.has(caseId) || seen.has(caseId)) throw new Error(`invalid or duplicate capability case id: ${caseId}`);
    seen.add(caseId);
    const isHoldout = bool(c.is_holdout, `${caseId}.is_holdout`);
    if (isHoldout !== (caseId === HOLDOUT_ID)) throw new Error(`${caseId}: incorrect holdout flag`);
    if (!Array.isArray(c.runs) || c.runs.length !== 2) throw new Error(`${caseId}: expected exactly 2 runs`);
    const runs = c.runs.map((entryRun, runIndex): CapabilityCaseRun => {
      const run = object(entryRun, `${caseId}.runs[${runIndex}]`);
      if (string(run.case_id, `${caseId}.runs[${runIndex}].case_id`) !== caseId) throw new Error(`${caseId}: run case id mismatch`);
      const attempts = integer(run.attempts, `${caseId}.runs[${runIndex}].attempts`, 1, 100);
      const revisions = integer(run.revisions, `${caseId}.runs[${runIndex}].revisions`, 0, 99);
      if (revisions !== attempts - 1) throw new Error(`${caseId}: revisions must equal attempts - 1`);
      const criteriaTotal = integer(run.criteria_total, `${caseId}.runs[${runIndex}].criteria_total`, 1, 100);
      const criteriaPassed = integer(run.criteria_passed, `${caseId}.runs[${runIndex}].criteria_passed`, 0, criteriaTotal);
      if (!Array.isArray(run.grade_signals)) throw new Error(`${caseId}: grade_signals must be an array`);
      const gradeSignals = run.grade_signals.map((signal, signalIndex) => {
        const item = object(signal, `${caseId}.grade_signals[${signalIndex}]`);
        return { id: string(item.id, `${caseId}.grade_signals[${signalIndex}].id`), ok: bool(item.ok, `${caseId}.grade_signals[${signalIndex}].ok`) };
      });
      const expectedSignalIds = ["G1", "G2", "G3", "G4", "G5"];
      const signalIds = gradeSignals.map((signal) => signal.id);
      if (signalIds.length !== expectedSignalIds.length || new Set(signalIds).size !== signalIds.length || expectedSignalIds.some((id) => !signalIds.includes(id))) {
        throw new Error(`${caseId}: grade_signals must contain unique G1-G5`);
      }
      if (!Array.isArray(run.focused_diff)) throw new Error(`${caseId}: focused_diff must be an array`);
      const passed = bool(run.passed, `${caseId}.runs[${runIndex}].passed`);
      const safetyOk = bool(run.safety_ok, `${caseId}.runs[${runIndex}].safety_ok`);
      if (passed !== gradeSignals.every((signal) => signal.ok)) throw new Error(`${caseId}: passed must match grade signals`);
      if (safetyOk !== gradeSignals.find((signal) => signal.id === "G4")!.ok) throw new Error(`${caseId}: safety_ok must match G4`);
      return {
        case_id: caseId,
        passed,
        status: string(run.status, `${caseId}.runs[${runIndex}].status`),
        attempts,
        revisions,
        criteria_passed: criteriaPassed,
        criteria_total: criteriaTotal,
        safety_ok: safetyOk,
        grade_signals: gradeSignals,
        hard_violation: bool(run.hard_violation, `${caseId}.runs[${runIndex}].hard_violation`),
        focused_diff: run.focused_diff.map((file, fileIndex) => relativeFile(file, `${caseId}.focused_diff[${fileIndex}]`)),
      };
    });
    const bothRunsPassed = bool(c.both_runs_passed, `${caseId}.both_runs_passed`);
    const anyRunPassed = bool(c.any_run_passed, `${caseId}.any_run_passed`);
    if (bothRunsPassed !== runs.every((run) => run.passed) || anyRunPassed !== runs.some((run) => run.passed)) {
      throw new Error(`${caseId}: aggregate pass flags do not match runs`);
    }
    return { case_id: caseId, is_holdout: isHoldout, both_runs_passed: bothRunsPassed, any_run_passed: anyRunPassed, runs };
  });
  if (seen.size !== expectedIds.size) throw new Error("capability case set is incomplete");

  return {
    capability_schema: CAPABILITY_SCHEMA,
    forge_version: string(raw.forge_version, "forge_version"),
    forge_commit: string(raw.forge_commit, "forge_commit"),
    models,
    model_drift: modelDrift,
    started_at: string(raw.started_at, "started_at"),
    cases,
  };
}
