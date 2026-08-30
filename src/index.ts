/**
 * opencode-forge — OpenCode V1 plugin.
 *
 * Exposes ONE tool, `forge`, implementing the pipeline:
 *   fresh worker session -> forge-executed success-criterion probes -> fresh payload-only judge
 *   -> PASS (verified) | REVISE (fresh worker revision) | REQUEST_CHECK (forge runs caller-predeclared
 *   additional checks, then one final judge decision) — always terminal.
 *
 * Configure in opencode.json:
 *   { "plugin": [["opencode-forge", { "workerModel": "opencode-go/glm-5.3-flash", "judgeModel": "openai/gpt-5.6-sol" }]] }
 *
 * The judge model must differ from the worker model (fail closed otherwise).
 */

import { tool, type Plugin, type PluginInput } from "@opencode-ai/plugin";
import { forgeArgShape, resolveForgeConfig, validateContract } from "./types.ts";
import { runPipeline } from "./pipeline.ts";
import { SdkSessionRunner } from "./sdk.ts";
import { SessionGuard } from "./guard.ts";

export const Forge: Plugin = async (input: PluginInput, options?: Record<string, unknown>) => {
  const guard = new SessionGuard();
  return {
    // Plugin-side enforcement for forge-managed child sessions: workers get no
    // bash/task/subagent and cannot mutate protected paths; judges get nothing.
    "tool.execute.before": async (toolInput, output) => {
      const denial = guard.check(toolInput.sessionID, toolInput.tool, output.args);
      if (denial) throw new Error(denial);
    },

    tool: {
      forge: tool({
        description:
          "Run a supervised worker/judge pipeline against this worktree. " +
          "Spawns a fresh worker session constrained to read/edit tools (no bash, no subagents), " +
          "then executes EVERY success_criteria probe itself (never worker/judge-authored shell), " +
          "then an independent judge session that sees only the structured contract, forge-captured Git evidence, " +
          "and probe results — never worker claims. Judge verdicts: PASS (terminal verified), " +
          "REVISE (cited criterion ids + corrections drive a fresh worker revision, max 2 revisions / 3 attempts), " +
          "or REQUEST_CHECK (only caller-predeclared additional_checks ids; forge executes those probes and returns " +
          "results for one final PASS/REVISE decision; invalid or repeated requests become revision/failure evidence). " +
          "Exhaustion escalates with unresolved criteria and exact evidence. " +
          "Requires a clean Git worktree and an exclusive forge lock.",
        args: forgeArgShape,
        async execute(args, ctx) {
          const config = resolveForgeConfig(options);
          const contract = validateContract(args as Record<string, unknown>, config);
          const runner = new SdkSessionRunner(input.client, ctx.worktree);
          const result = await runPipeline({ contract, config }, {
            runner,
            guard,
            worktree: ctx.worktree,
            callerSessionID: ctx.sessionID,
            signal: ctx.abort,
          });
          ctx.metadata({ title: `forge: ${result.status} (${result.attempts} attempt${result.attempts === 1 ? "" : "s"})` });
          const lines = [
            `FORGE RESULT: ${result.status.toUpperCase()} — ${result.summary}`,
            "",
            ...result.evidence.map((e) => `- ${e}`),
          ];
          if (result.detail) lines.push("", "## Evidence detail", result.detail);
          return { title: `forge: ${result.status}`, output: lines.join("\n"), metadata: { status: result.status, attempts: result.attempts } };
        },
      }),
    },
  };
};

export default Forge;
