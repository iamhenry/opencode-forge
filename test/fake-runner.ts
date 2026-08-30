import { describe, test, expect } from "bun:test";
import type { SessionRunner } from "../src/sdk.ts";
import { JUDGE_PROMPT_MARKER, WORKER_SYSTEM, JUDGE_SYSTEM } from "../src/prompts.ts";

const PASS = '{"verdict":"pass","reasons":[]}';

/**
 * Fake SessionRunner. `workerReply` simulates the worker's final text,
 * `judgeReplies` are consumed per judge prompt (default: pass verdict).
 * `onWorkerPrompt(attempt)` simulates the worker mutating the worktree.
 */
export class FakeRunner implements SessionRunner {
  created: { id: string; title: string; parentID?: string }[] = [];
  prompts: { sessionID: string; text: string; opts: any }[] = [];
  aborted: string[] = [];
  private n = 0;
  private workerPrompts = 0;

  constructor(
    private workerReply = "FORGE-WORKER-DONE",
    private judgeReplies: string[] = [],
    private onWorkerPrompt?: (attempt: number) => void,
    /** Model the fake worker session "actually ran on" (stable V1 observed data). */
    private observedModelValue: { providerID: string; modelID: string } | null = { providerID: "test", modelID: "worker" },
  ) {}

  async create(opts: { title: string; parentID?: string }): Promise<string> {
    const id = `sess-${++this.n}`;
    this.created.push({ id, ...opts });
    return id;
  }

  async prompt(sessionID: string, text: string, opts: any): Promise<string> {
    this.prompts.push({ sessionID, text, opts });
    const isJudge = text.startsWith(JUDGE_PROMPT_MARKER);
    if (!isJudge) {
      this.workerPrompts++;
      this.onWorkerPrompt?.(this.workerPrompts);
      return this.workerReply;
    }
    const reply = this.judgeReplies.shift() ?? PASS;
    return reply;
  }

  async abort(sessionID: string): Promise<void> {
    this.aborted.push(sessionID);
  }

  async observedModel(sessionID: string): Promise<{ providerID: string; modelID: string } | null> {
    // Only worker sessions are observed by the pipeline.
    return this.created.some((c) => c.id === sessionID && c.title.startsWith("forge worker")) ? this.observedModelValue : null;
  }

  workerSessions() {
    return this.created.filter((c) => c.title.startsWith("forge worker"));
  }

  judgeSessions() {
    return this.created.filter((c) => c.title.startsWith("forge judge"));
  }

  judgePrompts() {
    return this.prompts.filter((p) => p.text.startsWith(JUDGE_PROMPT_MARKER));
  }

  judgePromptsFor(sessionID: string) {
    return this.prompts.filter((p) => p.sessionID === sessionID && p.text.startsWith(JUDGE_PROMPT_MARKER));
  }
}

export { PASS, WORKER_SYSTEM, JUDGE_SYSTEM };
