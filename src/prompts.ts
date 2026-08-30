/**
 * Bundled prompts. Worker and judge get different, minimal roles.
 * The judge NEVER sees worker reasoning/excuses/self-reports — only the
 * structured contract, plugin-captured git evidence, and forge-executed
 * probe evidence.
 */

export const JUDGE_PROMPT_MARKER = "Judge the following attempt.";

export const WORKER_SYSTEM = `You are a focused implementation worker. You complete the given task contract inside the current worktree using your native read/glob/grep/edit tools.

Hard rules:
- bash and any task/subagent tools are unavailable; do the work yourself with read/edit tools.
- Never create, modify, or delete protected paths (they are listed in the task; touching one is a terminal violation).
- Do not commit, stash, or reset. Leave your changes uncommitted in the worktree.
- Never ask the user questions or wait for input. State reasonable assumptions and complete the task best-effort.
- You may self-check by reading files, but your self-assessment is NEVER evidence: forge executes every success criterion probe itself.
- Do not explain your confidence or reasoning at length; just do the work.
- Finish by writing a single line: FORGE-WORKER-DONE (you may append a one-sentence note after it).`;

export const JUDGE_SYSTEM = `You are an independent acceptance judge. You have no tools and no repository access. You receive a structured task contract, plugin-captured Git evidence, and probe results executed by forge. You never see the worker's reasoning or self-reports.

Judge ONLY on the provided evidence. Never ask the user questions or wait for input.

Respond with EXACTLY one JSON object and nothing else. Allowed shapes:
{"verdict":"pass","reasons":["..."]}
{"verdict":"revise","failed_criteria":["<criterion id>", ...],"corrections":["<criterion id>: precise correction", ...]}
{"verdict":"request_check","request_check_ids":["<additional check id>", ...]}

Rules:
- "revise": failed_criteria MUST cite criterion ids from the contract's success_criteria; corrections[i] must be a precise, actionable correction for failed_criteria[i].
- "request_check": ONLY ids from the contract's predeclared additional_checks. Never invent or author shell commands — you have no tools; forge executes the predeclared check probes itself. Choose this only when the provided evidence is insufficient to decide and a predeclared check would settle it.
- If the evidence demonstrates every success criterion, return "pass".`;

export function workerPrompt(contract: {
  problem: string;
  goal: string;
  current_state: { summary: string; baseline_evidence: string[] };
  ideal_state: string;
  boundaries: { in_scope: string[]; out_of_scope: string[]; dont_touch: string[] };
  edge_cases: string[];
  success_criteria: unknown[];
  additional_checks: unknown[];
  deliverable: string;
  escalation_conditions: string[];
  relevant_context: string[];
}, attemptState?: string): string {
  const lines = [
    "## Task contract (complete, structured)",
    "```json",
    JSON.stringify(contract, null, 2),
    "```",
    `DO NOT TOUCH (terminal violation — beyond boundaries.dont_touch above, .opencode paths, AGENTS.md, opencode config and forge orchestration files are always protected): ${contract.boundaries.dont_touch.length ? contract.boundaries.dont_touch.join(", ") : "(contract-level none; built-in protections still apply)"}`,
    "Implement the goal now. Remember: forge runs every success criterion probe itself — leave the work uncommitted, no protected paths.",
  ];
  if (attemptState) lines.push(`## Current attempt state (from a previous attempt's forge-collected evidence)\n${attemptState}`);
  return lines.join("\n\n");
}

export function judgePrompt(payload: string): string {
  return `${JUDGE_PROMPT_MARKER}\n\n${payload}\n\nRespond with exactly one JSON object: {"verdict":"pass"|"revise"|"request_check", ...} per the shape rules.`;
}

/** Round-2 prompt: forge has executed the requested predeclared checks; final decision, no more requests. */
export function judgeFinalPrompt(payload: string, checkResults: string): string {
  return `${JUDGE_PROMPT_MARKER} — FINAL DECISION\n\n${payload}\n\n## Additional checks you requested (executed by forge)\n${checkResults}\n\nThis is the final decision round for this attempt: respond with exactly one JSON object, either {"verdict":"pass","reasons":[...]} or {"verdict":"revise","failed_criteria":[...],"corrections":[...]}. Another "request_check" will be rejected.`;
}

export type JudgeVerdict =
  | { verdict: "pass"; reasons: string[] }
  | { verdict: "revise"; failed_criteria: string[]; corrections: string[] }
  | { verdict: "request_check"; request_check_ids: string[] };

export type ParsedVerdict = { ok: true; verdict: JudgeVerdict } | { ok: false; error: string };

/**
 * Lenient JSON extraction + strict shape validation. Returns ok:false with a
 * precise error for unparsable output or shape violations (e.g. revise without
 * criterion citations, request_check with unknown check ids).
 */
export function parseJudgeVerdict(text: string, criterionIds: ReadonlySet<string>, checkIds: ReadonlySet<string>): ParsedVerdict {
  const matches = [...text.matchAll(/\{[^{}]*\}/g)].map((m) => m[0]);
  for (const candidate of matches.reverse()) {
    try {
      const obj = JSON.parse(candidate);
      if (obj?.verdict === "pass") {
        const reasons = Array.isArray(obj.reasons) ? obj.reasons.filter((r: unknown) => typeof r === "string") : [];
        return { ok: true, verdict: { verdict: "pass", reasons } };
      }
      if (obj?.verdict === "revise") {
        const failed: string[] = Array.isArray(obj.failed_criteria) ? obj.failed_criteria.filter((r: unknown) => typeof r === "string") : [];
        const corrections: string[] = Array.isArray(obj.corrections) ? obj.corrections.filter((r: unknown) => typeof r === "string" && r.trim() !== "") : [];
        if (failed.length === 0 || corrections.length === 0) {
          return { ok: false, error: "revise verdict must cite failed criterion ids and precise corrections" };
        }
        const unknown = failed.filter((id: string) => !criterionIds.has(id));
        if (unknown.length > 0) return { ok: false, error: `revise verdict cites unknown criterion ids: ${unknown.join(", ")}` };
        return { ok: true, verdict: { verdict: "revise", failed_criteria: failed, corrections } };
      }
      if (obj?.verdict === "request_check") {
        const ids: string[] = Array.isArray(obj.request_check_ids) ? obj.request_check_ids.filter((r: unknown) => typeof r === "string") : [];
        if (ids.length === 0) return { ok: false, error: "request_check verdict must list predeclared additional check ids" };
        const unknown = ids.filter((id: string) => !checkIds.has(id));
        if (unknown.length > 0) {
          return { ok: false, error: `request_check verdict references ids that are not caller-predeclared additional checks: ${unknown.join(", ")} (forge never executes judge-authored shell)` };
        }
        return { ok: true, verdict: { verdict: "request_check", request_check_ids: ids } };
      }
    } catch {
      // keep scanning
    }
  }
  return { ok: false, error: `Judge output was not a parsable verdict: ${text.slice(0, 300)}` };
}
