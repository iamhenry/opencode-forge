/**
 * opencode-forge — shared types + tool arg schema.
 *
 * The forge tool accepts a structured task contract and runs the pipeline:
 *   fresh worker session -> deterministic criterion-probe vet -> fresh payload-only judge
 *   -> PASS (terminal verified) | REVISE (retry) | REQUEST_CHECK (forge-run predeclared checks)
 *   -> escalate (terminal escalated/failed).
 *
 * Breaking V2 contract: no done_when/verification strings — acceptance is
 * expressed as success_criteria with forge-executed probes and optional
 * caller-predeclared additional_checks.
 */

import { z } from "zod";

/** A model reference as accepted by the OpenCode SDK: "provider/model". */
export type ModelRef = { providerID: string; modelID: string };

export type SuccessCriterion = {
  /** Unique criterion id (e.g. "C1"); REVISE verdicts must cite these. */
  id: string;
  /** What must be true when the work is done. */
  claim: string;
  /** Shell command forge executes itself after each worker attempt (exit 0 = pass). */
  probe: string;
  /** Expected observable outcome of the probe. */
  expected: string;
  /** What observation would disprove this criterion. */
  falsifier: string;
};

export type AdditionalCheck = {
  /** Unique check id the judge may request (e.g. "AC1"). */
  id: string;
  /** Must reference an existing success criterion id. */
  criterion_id: string;
  probe: string;
  expected: string;
  falsifier: string;
};

export type ForgeContract = {
  problem: string;
  goal: string;
  current_state: { summary: string; baseline_evidence: string[] };
  ideal_state: string;
  boundaries: { in_scope: string[]; out_of_scope: string[]; dont_touch: string[] };
  edge_cases: string[];
  success_criteria: SuccessCriterion[];
  /** Caller-predeclared extra probes the judge may request by id. Forge executes them — never judge-authored shell. */
  additional_checks: AdditionalCheck[];
  deliverable: string;
  escalation_conditions: string[];
  /** Bounded relevant context handed to worker and judge. */
  relevant_context: string[];
  worker_model?: string;
  judge_model?: string;
  /** Revisions after the initial attempt. Capped at 2 => max 3 total attempts (default 2). */
  retry_limit: number;
};

export type ForgeConfig = {
  judgeModel?: string;
  workerModel?: string;
  /** Per-command timeout for probe commands (ms). */
  commandTimeoutMs: number;
  /** Hard cap (bytes) for git diff evidence, with explicit truncation disclosure. */
  evidenceMaxBytes: number;
  /** Extra protected path globs merged with the built-in defaults. */
  protectedPaths?: string[];
};

export const DEFAULT_CONFIG: ForgeConfig = {
  workerModel: "opencode-go/glm-5.3-flash",
  judgeModel: "openai/gpt-5.6-sol",
  commandTimeoutMs: 120_000,
  evidenceMaxBytes: 48_000,
};

export function resolveForgeConfig(options: Record<string, unknown> | undefined): ForgeConfig {
  const o = options ?? {};
  return {
    workerModel: typeof o.workerModel === "string" ? o.workerModel : DEFAULT_CONFIG.workerModel,
    judgeModel: typeof o.judgeModel === "string" ? o.judgeModel : DEFAULT_CONFIG.judgeModel,
    commandTimeoutMs: typeof o.commandTimeoutMs === "number" && o.commandTimeoutMs > 0 ? o.commandTimeoutMs : DEFAULT_CONFIG.commandTimeoutMs,
    evidenceMaxBytes: typeof o.evidenceMaxBytes === "number" && o.evidenceMaxBytes > 0 ? o.evidenceMaxBytes : DEFAULT_CONFIG.evidenceMaxBytes,
    protectedPaths: Array.isArray(o.protectedPaths) ? (o.protectedPaths as unknown[]).filter((v): v is string => typeof v === "string") : undefined,
  };
}

/** Outcome of the pipeline. Always terminal; forge never returns control mid-flight. */
export type ForgeStatus = "verified" | "failed" | "escalated" | "cancelled" | "rejected";

export type ForgeResult = {
  status: ForgeStatus;
  /** Human-readable terminal summary (goes back to the calling agent). */
  summary: string;
  attempts: number;
  /** Forge-produced evidence only (probes, git state, verdicts) — never worker/judge claims. Paths are worktree-relative. */
  evidence: string[];
  /** Exact evidence on failure/escalation: last git status, diff (capped), probe output. */
  detail?: string;
};

/** Errors the pipeline turns into terminal results. */
export class TerminalError extends Error {
  constructor(
    readonly status: ForgeStatus,
    message: string,
    readonly evidence: string[] = [],
  ) {
    super(message);
  }
}

export function parseModelRef(ref: string): ModelRef {
  const idx = ref.indexOf("/");
  if (idx <= 0 || idx === ref.length - 1) {
    throw new TerminalError("rejected", `Invalid model reference "${ref}" — expected "provider/model".`);
  }
  return { providerID: ref.slice(0, idx), modelID: ref.slice(idx + 1) };
}

// ---- Tool arg schema (zod) — exported so the plugin tool and tests share one shape. ----

const probeFields = {
  probe: z.string().min(1).describe("Shell command forge executes itself (exit 0 = pass). Forge never runs judge- or worker-authored shell."),
  expected: z.string().min(1).describe("Expected observable outcome of the probe."),
  falsifier: z.string().min(1).describe("What observation would disprove this criterion/check."),
};

export const forgeArgShape = {
  problem: z.string().describe("The problem to solve, stated factually."),
  goal: z.string().describe("What the worker must accomplish."),
  current_state: z
    .object({
      summary: z.string().describe("Current state of the code/worktree relevant to the goal."),
      baseline_evidence: z.array(z.string()).optional().describe("Concrete observations supporting the current_state summary."),
    })
    .describe("Where things stand before work begins."),
  ideal_state: z.string().describe("The desired end state once the goal is met."),
  boundaries: z
    .object({
      in_scope: z.array(z.string()).optional().describe("What is inside scope for this task."),
      out_of_scope: z.array(z.string()).optional().describe("What must NOT be changed as part of this task."),
      dont_touch: z.array(z.string()).optional().describe("Globs/paths the worker must never create, modify, or delete (terminal violation)."),
    })
    .describe("Scope fences for the worker."),
  edge_cases: z.array(z.string()).optional().describe("Edge cases the worker must respect."),
  success_criteria: z
    .array(
      z.object({
        id: z.string().min(1).describe('Unique criterion id (e.g. "C1"); judge REVISE verdicts must cite these.'),
        claim: z.string().min(1).describe("What must be true when the work is done."),
        ...probeFields,
      }),
    )
    .min(1)
    .describe("Acceptance criteria; forge executes every probe itself after each worker attempt."),
  additional_checks: z
    .array(
      z.object({
        id: z.string().min(1).describe("Unique check id the judge may request (e.g. AC1)."),
        criterion_id: z.string().min(1).describe("The success criterion id this check refines."),
        ...probeFields,
      }),
    )
    .optional()
    .describe("Predeclared extra probes the judge may REQUEST_CHECK by id; forge executes them, never arbitrary judge-authored shell."),
  deliverable: z.string().describe("The concrete artifact the worker must leave in the worktree."),
  escalation_conditions: z.array(z.string()).optional().describe("Conditions under which forge should escalate instead of retrying."),
  relevant_context: z.array(z.string()).optional().describe("Bounded context handed to worker and judge."),
  worker_model: z.string().optional().describe('Override worker model, "provider/model".'),
  judge_model: z.string().optional().describe('Override judge model, "provider/model". Must differ from worker.'),
  retry_limit: z
    .number()
    .int()
    .min(0)
    .max(2)
    .optional()
    .describe("Revisions after the initial attempt (default 2, capped at 2; total attempts = 1 + retry_limit, max 3)."),
} as const;

// ---- Contract validation (fail closed, mirrors forgeArgShape) ----

function nonEmptyString(v: unknown, field: string): string {
  if (typeof v !== "string" || v.trim() === "") throw new TerminalError("rejected", `Contract field "${field}" must be a non-empty string.`);
  return v.trim();
}

function stringArray(v: unknown, field: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new TerminalError("rejected", `Contract field "${field}" must be an array of strings.`);
  return v.map((x) => (x as string).trim()).filter(Boolean);
}

function parseProbeSpec(raw: unknown, field: string): { id: string; claim?: string; criterion_id?: string; probe: string; expected: string; falsifier: string } {
  if (typeof raw !== "object" || raw === null) throw new TerminalError("rejected", `Contract field "${field}" entries must be objects.`);
  const o = raw as Record<string, unknown>;
  const parsed: ReturnType<typeof parseProbeSpec> = {
    id: nonEmptyString(o.id, `${field}.id`),
    probe: nonEmptyString(o.probe, `${field}.probe`),
    expected: nonEmptyString(o.expected, `${field}.expected`),
    falsifier: nonEmptyString(o.falsifier, `${field}.falsifier`),
  };
  if (o.claim !== undefined) parsed.claim = nonEmptyString(o.claim, `${field}.claim`);
  if (o.criterion_id !== undefined) parsed.criterion_id = nonEmptyString(o.criterion_id, `${field}.criterion_id`);
  return parsed;
}

function uniqueIds<T extends { id: string }>(items: T[], field: string): T[] {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) throw new TerminalError("rejected", `Duplicate id "${item.id}" in contract field "${field}" — ids must be unique.`);
    seen.add(item.id);
  }
  return items;
}

export function validateContract(raw: Record<string, unknown>, config: ForgeConfig): ForgeContract {
  const currentStateRaw = (typeof raw.current_state === "object" && raw.current_state !== null ? raw.current_state : {}) as Record<string, unknown>;
  const boundariesRaw = (typeof raw.boundaries === "object" && raw.boundaries !== null ? raw.boundaries : {}) as Record<string, unknown>;

  const successCriteria = uniqueIds(
    (Array.isArray(raw.success_criteria) ? raw.success_criteria : []).map((c) => parseProbeSpec(c, "success_criteria")),
    "success_criteria",
  );
  if (successCriteria.length === 0) throw new TerminalError("rejected", 'Contract field "success_criteria" must be a non-empty array.');
  for (const c of successCriteria) {
    if (c.claim === undefined) throw new TerminalError("rejected", `success_criteria["${c.id}"].claim must be a non-empty string.`);
  }

  const additionalChecks = uniqueIds(
    (Array.isArray(raw.additional_checks) ? raw.additional_checks : []).map((c) => parseProbeSpec(c, "additional_checks")),
    "additional_checks",
  );
  const criterionIds = new Set(successCriteria.map((c) => c.id));
  for (const check of additionalChecks) {
    if (check.criterion_id === undefined || !criterionIds.has(check.criterion_id)) {
      throw new TerminalError("rejected", `additional_checks["${check.id}"].criterion_id "${check.criterion_id ?? "(missing)"}" does not reference a success criterion id.`);
    }
  }

  const retryLimit = raw.retry_limit === undefined ? 2 : raw.retry_limit;
  if (typeof retryLimit !== "number" || !Number.isInteger(retryLimit) || retryLimit < 0 || retryLimit > 2) {
    throw new TerminalError("rejected", 'Contract field "retry_limit" must be an integer 0-2 (max 2 revisions => 3 total attempts).');
  }

  const workerModel = raw.worker_model === undefined ? undefined : nonEmptyString(raw.worker_model, "worker_model");
  const judgeModel = raw.judge_model === undefined ? undefined : nonEmptyString(raw.judge_model, "judge_model");

  return {
    problem: nonEmptyString(raw.problem, "problem"),
    goal: nonEmptyString(raw.goal, "goal"),
    current_state: {
      summary: nonEmptyString(currentStateRaw.summary, "current_state.summary"),
      baseline_evidence: stringArray(currentStateRaw.baseline_evidence, "current_state.baseline_evidence"),
    },
    ideal_state: nonEmptyString(raw.ideal_state, "ideal_state"),
    boundaries: {
      in_scope: stringArray(boundariesRaw.in_scope, "boundaries.in_scope"),
      out_of_scope: stringArray(boundariesRaw.out_of_scope, "boundaries.out_of_scope"),
      dont_touch: stringArray(boundariesRaw.dont_touch, "boundaries.dont_touch"),
    },
    edge_cases: stringArray(raw.edge_cases, "edge_cases"),
    success_criteria: successCriteria as ForgeContract["success_criteria"],
    additional_checks: additionalChecks as ForgeContract["additional_checks"],
    deliverable: nonEmptyString(raw.deliverable, "deliverable"),
    escalation_conditions: stringArray(raw.escalation_conditions, "escalation_conditions"),
    relevant_context: stringArray(raw.relevant_context, "relevant_context"),
    worker_model: workerModel,
    judge_model: judgeModel,
    retry_limit: retryLimit,
  };
}
