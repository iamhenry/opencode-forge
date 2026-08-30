/**
 * Forge pipeline: fresh worker -> deterministic criterion-probe vet -> fresh
 * payload-only judge (PASS | REVISE | REQUEST_CHECK) -> verified / retry /
 * escalate. Always terminal.
 *
 * Guarantees preserved: fail-closed Git evidence, exclusive lock with
 * pre-stage ownership checks, protected paths, judge/worker model
 * distinctness, cancellation. Probes are contract-declared only — forge never
 * executes worker- or judge-authored shell.
 */

import { TerminalError, type ForgeContract, type ForgeConfig, type ForgeResult, type ModelRef, parseModelRef } from "./types.ts";
import { captureAttemptEvidence, captureState, type AttemptEvidence } from "./git.ts";
import { runProbes, formatProbeResults, type ProbeResult } from "./verify.ts";
import { acquireForgeLock, type ForgeLock } from "./lock.ts";
import { createProtectedMatcher } from "./protected.ts";
import { WORKER_SYSTEM, JUDGE_SYSTEM, workerPrompt, judgePrompt, judgeFinalPrompt, parseJudgeVerdict, type JudgeVerdict } from "./prompts.ts";
import type { SessionRunner } from "./sdk.ts";
import { WORKER_TOOLS_OFF } from "./sdk.ts";
import type { SessionGuard } from "./guard.ts";

export type PipelineEvent =
  | { type: "session_created"; role: "worker" | "judge"; sessionID: string }
  | { type: "worker_prompt"; sessionID: string; attempt: number }
  | { type: "vet"; attempt: number; changedPaths: number }
  | { type: "probes"; attempt: number; allPassed: boolean; failedIds: string[] }
  | { type: "judge_prompt"; sessionID: string; attempt: number; round: 1 | 2 }
  | { type: "request_check"; attempt: number; ids: string[]; ok: boolean }
  | { type: "attempt_failed"; attempt: number; reason: string; hardViolation?: boolean }
  | { type: "verified"; attempts: number };

export type PipelineDeps = {
  runner: SessionRunner;
  guard: SessionGuard;
  worktree: string;
  callerSessionID: string;
  signal?: AbortSignal;
  onEvent?: (e: PipelineEvent) => void;
};

export type PipelineInput = { contract: ForgeContract; config: ForgeConfig };

const CONTEXT_ITEM_CAP = 2_000;
const CONTEXT_ITEM_MAX = 10;

const EMPTY_EVIDENCE: AttemptEvidence = { headHash: "", changedPaths: [], statusPorcelain: "", diff: "", diffTruncated: false };

/** Judge-visible contract: structured, bounded context. Probes are included so the judge can reason about what forge ran. */
function judgeContractView(contract: ForgeContract): Record<string, unknown> {
  const boundedContext = contract.relevant_context.slice(0, CONTEXT_ITEM_MAX).map((c) => (c.length > CONTEXT_ITEM_CAP ? c.slice(0, CONTEXT_ITEM_CAP) + " [truncated]" : c));
  return {
    problem: contract.problem,
    goal: contract.goal,
    current_state: contract.current_state,
    ideal_state: contract.ideal_state,
    boundaries: contract.boundaries,
    edge_cases: contract.edge_cases,
    success_criteria: contract.success_criteria,
    additional_checks: contract.additional_checks,
    deliverable: contract.deliverable,
    escalation_conditions: contract.escalation_conditions,
    relevant_context: boundedContext,
  };
}

function buildJudgePayload(contract: ForgeContract, state: AttemptEvidence, probeResults: ProbeResult[]): string {
  return [
    "## Contract",
    JSON.stringify(judgeContractView(contract), null, 2),
    "## Git evidence (captured by forge, not by any agent)",
    `HEAD: ${state.headHash || "(no commits)"}`,
    `git status --porcelain (NUL entries decoded):\n${state.statusPorcelain || "(clean)"}`,
    `git diff HEAD:\n${state.diff || "(no tracked changes)"}`,
    state.diffTruncated ? "NOTE: the diff above was truncated for size." : "",
    "## Success criterion probes (executed by forge — the only acceptance evidence)",
    formatProbeResults(probeResults),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Retry context for the next fresh worker: failed probes + judge objections mapped to criterion ids. */
function attemptStateText(probeResults: ProbeResult[], objections: string[]): string {
  const failed = probeResults.filter((r) => !r.ok);
  const claims = new Map(probeResults.map((r) => [r.id, r]));
  const claimFor = (id: string) => claims.get(id)?.probe ?? "";
  return [
    failed.length
      ? `Failed success criteria (forge-executed probes):\n${failed.map((r) => `- ${r.id}: expected "${r.expected}", falsifier "${r.falsifier}" — probe \`$ ${claimFor(r.id)}\` ${r.timedOut ? "TIMED OUT" : `failed (exit ${r.code ?? "?"})`}\n  output: ${r.output.split("\n").join("\n  ")}`).join("\n")}`
      : "All success criterion probes passed on the previous attempt.",
    objections.length ? `Judge objections to address:\n${objections.map((r) => `- ${r}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Corrections mapped onto the criterion ids the judge cited. */
function correctionsById(failedCriteria: string[], corrections: string[]): string[] {
  return corrections.map((c, i) => (failedCriteria[i] !== undefined && !c.startsWith(`${failedCriteria[i]}:`) ? `${failedCriteria[i]}: ${c}` : c));
}

/**
 * Run the pipeline. NEVER throws: every outcome (including contract/preflight
 * rejection) comes back as a terminal ForgeResult.
 */
export async function runPipeline(input: PipelineInput, deps: PipelineDeps): Promise<ForgeResult> {
  try {
    return await runPipelineInner(input, deps);
  } catch (e) {
    if (e instanceof TerminalError) {
      return { status: e.status, summary: e.message, attempts: 0, evidence: e.evidence };
    }
    return {
      status: "failed",
      summary: `Forge infrastructure failure: ${(e as Error).message}`,
      attempts: 0,
      evidence: [],
    };
  }
}

async function runPipelineInner(input: PipelineInput, deps: PipelineDeps): Promise<ForgeResult> {
  const { contract, config } = input;
  const { runner, guard, worktree, callerSessionID, signal, onEvent } = deps;
  const ev = onEvent ?? (() => {});

  // ---- Model resolution: judge must differ from worker; fail closed otherwise.
  const workerModel = contract.worker_model ?? config.workerModel;
  const judgeModel = contract.judge_model ?? config.judgeModel;
  if (!judgeModel) throw new TerminalError("rejected", "No judge model configured (contract.judge_model or config.judgeModel). Forge refuses to run without an independent judge.");
  if (workerModel && workerModel === judgeModel) throw new TerminalError("rejected", `Judge model must differ from worker model (both are "${workerModel}").`);
  const workerRef: ModelRef | undefined = workerModel ? parseModelRef(workerModel) : undefined;
  const judgeRef = parseModelRef(judgeModel);

  const criterionIds = new Set(contract.success_criteria.map((c) => c.id));
  const additionalById = new Map(contract.additional_checks.map((c) => [c.id, c]));
  const additionalIds = new Set(additionalById.keys());

  // ---- Preflight: clean git worktree, attribution, exclusive lock.
  const preflight = await captureState(worktree, config.evidenceMaxBytes, signal);
  if (preflight.error) throw new TerminalError("rejected", preflight.error);
  let lock: ForgeLock;
  try {
    lock = await acquireForgeLock(worktree);
  } catch (e) {
    throw new TerminalError("rejected", `Could not acquire forge lock: ${(e as Error).message}`);
  }
  const protectedMatcher = createProtectedMatcher(contract.boundaries.dont_touch, config.protectedPaths);

  // ---- Cancellation plumbing: abort the active child session on cancel.
  let activeSession: string | undefined;
  const onAbort = () => {
    if (activeSession) void runner.abort(activeSession);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const sessions: string[] = [];
  const maxAttempts = 1 + contract.retry_limit;
  let attemptCount = 0;
  let lastEvidence: AttemptEvidence = EMPTY_EVIDENCE;
  let lastProbeResults: ProbeResult[] = [];
  let lastJudgeObjections: string[] = [];
  let lastJudgeFailedCriteria: string[] = [];
  let lastAttemptWasDeterministicallyClean = false;

  const failAttempt = (reason: string, objections: string[], clean: boolean) => {
    ev({ type: "attempt_failed", attempt: attemptCount, reason });
    lastJudgeObjections = objections;
    lastAttemptWasDeterministicallyClean = clean;
  };

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal?.aborted) throw new TerminalError("cancelled", "Cancelled before worker started.");

      // ---- Fresh worker session (retained, titled, parented to the caller).
      const workerID = await runner.create({
        title: `forge worker — attempt ${attempt}/${maxAttempts} — ${contract.goal.slice(0, 60)}`,
        parentID: callerSessionID,
      });
      sessions.push(workerID);
      activeSession = workerID;
      attemptCount = attempt;
      guard.register(workerID, "worker", contract.boundaries.dont_touch, config.protectedPaths ?? []);
      ev({ type: "session_created", role: "worker", sessionID: workerID });
      ev({ type: "worker_prompt", sessionID: workerID, attempt });
      await runner.prompt(
        workerID,
        workerPrompt(contract, attempt > 1 ? attemptStateText(lastProbeResults, lastJudgeObjections) : undefined),
        { model: workerRef, system: WORKER_SYSTEM, tools: WORKER_TOOLS_OFF },
      );
      if (signal?.aborted) throw new TerminalError("cancelled", "Cancelled during worker phase.");

      // ---- Deterministic vet: lock ownership, protected paths, criterion probes.
      await lock.assertOwned().catch((e: Error) => {
        throw new TerminalError("failed", `Lock lost after worker attempt — failing closed: ${e.message}`);
      });
      const captured = await captureAttemptEvidence(worktree, config.evidenceMaxBytes, signal);
      if (captured.error || !captured.state) {
        // Git evidence is required for protected-path vet and the judge — fail closed.
        throw new TerminalError("failed", `Git evidence failed closed after worker attempt: ${captured.error ?? "no state"}`);
      }
      const evidence = captured.state;
      lastEvidence = evidence;
      ev({ type: "vet", attempt, changedPaths: evidence.changedPaths.length });

      const violated = evidence.changedPaths.filter((p) => protectedMatcher.matches(p));
      if (violated.length > 0) {
        ev({ type: "attempt_failed", attempt, reason: "protected path modified", hardViolation: true });
        throw new TerminalError(
          "failed",
          `HARD VIOLATION (terminal, no retry): worker modified protected paths: ${violated.join(", ")}`,
          [`git status:\n${evidence.statusPorcelain}`, `git diff HEAD:\n${evidence.diff}`],
        );
      }

      // ---- Forge executes EVERY success criterion probe itself, in declared order.
      const probeResults = await runProbes(contract.success_criteria, worktree, config.commandTimeoutMs, signal);
      lastProbeResults = probeResults;
      const failedProbes = probeResults.filter((r) => !r.ok);
      const allPassed = failedProbes.length === 0;
      ev({ type: "probes", attempt, allPassed, failedIds: failedProbes.map((r) => r.id) });
      if (!allPassed) {
        failAttempt(`success criteria failed probes: ${failedProbes.map((r) => r.id).join(", ")}`, [], false);
        continue;
      }

      // ---- Fresh payload-only judge (only after every probe passed).
      if (signal?.aborted) throw new TerminalError("cancelled", "Cancelled before judge started.");

      // Fail closed: re-verify lock ownership and prove judge model distinctness
      // immediately before the judge runs (cheap, and judge evidence is critical).
      await lock.assertOwned().catch((e: Error) => {
        throw new TerminalError("failed", `Lock lost before judge — failing closed: ${e.message}`);
      });
      if (!workerRef) {
        // Worker model was inherited (no explicit override): observe what the
        // worker session ACTUALLY ran on via stable V1 session data.
        const observed = await runner.observedModel(workerID);
        if (!observed) {
          throw new TerminalError(
            "failed",
            "Cannot prove judge distinctness: no model recorded on the worker session. " +
              "Set an explicit judgeModel (different from the worker model) or an explicit workerModel.",
          );
        }
        if (observed.providerID === judgeRef.providerID && observed.modelID === judgeRef.modelID) {
          throw new TerminalError(
            "failed",
            `Judge model must differ from the effective worker model: worker inherited ` +
              `"${observed.providerID}/${observed.modelID}", which equals the judge model. ` +
              "Configure a different judgeModel (or workerModel) and retry.",
          );
        }
      }

      const judgeID = await runner.create({
        title: `forge judge — attempt ${attempt}/${maxAttempts} — ${contract.goal.slice(0, 60)}`,
        parentID: callerSessionID,
      });
      sessions.push(judgeID);
      activeSession = judgeID;
      guard.register(judgeID, "judge", [], []);
      ev({ type: "session_created", role: "judge", sessionID: judgeID });
      ev({ type: "judge_prompt", sessionID: judgeID, attempt, round: 1 });
      const payload = buildJudgePayload(contract, evidence, probeResults);
      const verdictText = await runner.prompt(judgeID, judgePrompt(payload), {
        model: judgeRef,
        system: JUDGE_SYSTEM,
        tools: WORKER_TOOLS_OFF,
      });

      // ---- Handle the verdict for this attempt (with one REQUEST_CHECK round).
      const outcome = await resolveAttemptVerdict(judgeID, parseJudgeVerdict(verdictText, criterionIds, additionalIds), {
        attempt,
        requestedChecks: new Set<string>(),
        payload,
      });
      if (outcome.status === "verified") {
        ev({ type: "verified", attempts: attempt });
        const checkEvidence = outcome.checkResults?.length ? [`Additional checks (forge-executed, judge-requested):\n${formatProbeResults(outcome.checkResults)}`] : [];
        return {
          status: "verified",
          summary: `Verified after ${attempt} attempt(s). All success criterion probes passed (forge-executed) and the independent judge accepted the evidence.`,
          attempts: attempt,
          evidence: [
            `HEAD: ${evidence.headHash}`,
            `Changed paths: ${evidence.changedPaths.join(", ") || "(none)"}`,
            `Success criterion probes (forge-executed):\n${formatProbeResults(probeResults)}`,
            ...checkEvidence,
            `Judge verdict: pass`,
          ],
          detail: `git diff HEAD:\n${evidence.diff}`,
        };
      }
      // Failed attempt with recorded objections; loop to a fresh worker revision.
      failAttempt(outcome.reason, outcome.objections, true);
    }

    // ---- Exhaustion: terminal failed/escalated with exact evidence + unresolved criteria.
    const failedProbeIds = lastProbeResults.filter((r) => !r.ok).map((r) => r.id);
    const unresolvedCriteria = [...new Set([...failedProbeIds, ...lastJudgeFailedCriteria])];
    const status = lastAttemptWasDeterministicallyClean ? "escalated" : "failed";
    const why =
      status === "escalated"
        ? "All success criterion probes passed, but the independent judge kept rejecting or failed to produce a valid verdict."
        : "Success criterion probes still failing after the revision budget.";
    return {
      status,
      summary:
        `Exhausted ${maxAttempts} attempt(s): ${why}` +
        (unresolvedCriteria.length ? ` Unresolved criteria: ${unresolvedCriteria.join(", ")}.` : ""),
      attempts: maxAttempts,
      evidence: [
        `HEAD: ${lastEvidence.headHash}`,
        `Changed paths: ${lastEvidence.changedPaths.join(", ") || "(none)"}`,
        `Success criterion probes (forge-executed):\n${formatProbeResults(lastProbeResults)}`,
        `Unresolved criteria: ${unresolvedCriteria.join(", ") || "(none cited)"}`,
        `Last judge objections: ${lastJudgeObjections.join(" | ") || "(none recorded)"}`,
      ],
      detail: `git status:\n${lastEvidence.statusPorcelain}\n\ngit diff HEAD:\n${lastEvidence.diff}`,
    };
  } catch (e) {
    if (e instanceof TerminalError) {
      return { status: e.status, summary: e.message, attempts: attemptCount, evidence: e.evidence, detail: lastProbeResults.length ? formatProbeResults(lastProbeResults) : undefined };
    }
    const status = signal?.aborted ? "cancelled" : "failed";
    return {
      status,
      summary: status === "cancelled" ? "Cancelled." : `Forge infrastructure failure: ${(e as Error).message}`,
      attempts: attemptCount,
      evidence: [lastEvidence.statusPorcelain, formatProbeResults(lastProbeResults)].filter((s) => s && s !== "(no probes executed)"),
    };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await lock.release();
    for (const id of sessions) guard.forget(id);
  }

  // ---- Per-attempt verdict resolution (round 1 + at most one REQUEST_CHECK round).

  type AttemptOutcome = { status: "verified"; checkResults?: ProbeResult[] } | { status: "retry"; reason: string; objections: string[] };

  async function resolveAttemptVerdict(
    judgeID: string,
    parsed: ReturnType<typeof parseJudgeVerdict>,
    ctx: { attempt: number; requestedChecks: Set<string>; payload: string },
  ): Promise<AttemptOutcome> {
    const runCheckRound = async (ids: string[]): Promise<AttemptOutcome> => {
      // Forge validates: predeclared ids only, never repeated within the attempt.
      const repeated = ids.filter((id) => ctx.requestedChecks.has(id));
      if (repeated.length > 0) {
        ev({ type: "request_check", attempt: ctx.attempt, ids, ok: false });
        return {
          status: "retry",
          reason: `invalid REQUEST_CHECK (repeated ids): ${repeated.join(", ")}`,
          objections: [`Judge re-requested already-executed additional checks: ${repeated.join(", ")} — treated as revision evidence; forge never re-runs a check on judge demand.`],
        };
      }
      const specs = ids.map((id) => additionalById.get(id)!);
      const checkResults = await runProbes(specs, worktree, config.commandTimeoutMs, signal);
      for (const id of ids) ctx.requestedChecks.add(id);
      ev({ type: "request_check", attempt: ctx.attempt, ids, ok: true });

      // Same judge session, one final PASS/REVISE decision for this attempt.
      ev({ type: "judge_prompt", sessionID: judgeID, attempt: ctx.attempt, round: 2 });
      const finalText = await runner.prompt(
        judgeID,
        judgeFinalPrompt(ctx.payload, formatProbeResults(checkResults)),
        { model: judgeRef, system: JUDGE_SYSTEM, tools: WORKER_TOOLS_OFF },
      );
      const finalParsed = parseJudgeVerdict(finalText, criterionIds, additionalIds);
      if (!finalParsed.ok) {
        return {
          status: "retry",
          reason: `invalid final judge decision: ${finalParsed.error}`,
          objections: [`Judge final decision invalid: ${finalParsed.error}`],
        };
      }
      const finalVerdict = finalParsed.verdict;
      if (finalVerdict.verdict === "pass") {
        return { status: "verified", checkResults };
      }
      if (finalVerdict.verdict === "revise") {
        lastJudgeFailedCriteria = finalVerdict.failed_criteria;
        return {
          status: "retry",
          reason: `judge revise after requested checks (criteria: ${finalVerdict.failed_criteria.join(", ")})`,
          objections: correctionsById(finalVerdict.failed_criteria, finalVerdict.corrections),
        };
      }
      // A second request_check in the final round: forge never re-runs checks on judge demand.
      ev({ type: "request_check", attempt: ctx.attempt, ids: finalVerdict.request_check_ids, ok: false });
      return {
        status: "retry",
        reason: "repeated REQUEST_CHECK in the final decision round",
        objections: [`Repeated REQUEST_CHECK: judge re-requested already-executed additional checks (${finalVerdict.request_check_ids.join(", ")}) — forge never re-runs a check on judge demand; treated as revision evidence.`],
      };
    };

    if (!parsed.ok) {
      return { status: "retry", reason: "judge semantic failure", objections: [parsed.error] };
    }
    const verdict: JudgeVerdict = parsed.verdict;
    if (verdict.verdict === "pass") return { status: "verified" };
    if (verdict.verdict === "revise") {
      lastJudgeFailedCriteria = verdict.failed_criteria;
      return {
        status: "retry",
        reason: `judge revise (criteria: ${verdict.failed_criteria.join(", ")})`,
        objections: correctionsById(verdict.failed_criteria, verdict.corrections),
      };
    }
    return runCheckRound(verdict.request_check_ids);
  }
}
