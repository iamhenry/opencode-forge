import { describe, test, expect, afterEach } from "bun:test";
import { createGitRepo, type Fixture } from "./fixtures.ts";
import { FakeRunner, PASS } from "./fake-runner.ts";
import { runPipeline, type PipelineEvent } from "../src/pipeline.ts";
import { SessionGuard } from "../src/guard.ts";
import { writeFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { ForgeConfig, ForgeContract } from "../src/types.ts";

const CONFIG: ForgeConfig = { commandTimeoutMs: 10_000, evidenceMaxBytes: 48_000, judgeModel: "test/judge", workerModel: "test/worker" };

const CRITERIA = [
  {
    id: "C1",
    claim: "hello.txt exists containing hi",
    probe: "test -f hello.txt && grep -q hi hello.txt",
    expected: "exit 0",
    falsifier: "hello.txt missing or lacks hi",
  },
];
const ADDITIONAL = [
  {
    id: "AC1",
    criterion_id: "C1",
    probe: "grep -q hi hello.txt",
    expected: "exit 0",
    falsifier: "hello.txt lacks hi",
  },
];

const CONTRACT: ForgeContract = {
  problem: "no hello module",
  goal: "add a hello module",
  current_state: { summary: "repo has only README", baseline_evidence: ["README.md exists"] },
  ideal_state: "hello module with greeting",
  boundaries: { in_scope: ["hello.txt"], out_of_scope: ["README.md"], dont_touch: [] },
  edge_cases: [],
  success_criteria: CRITERIA,
  additional_checks: ADDITIONAL,
  deliverable: "uncommitted hello.txt in worktree",
  escalation_conditions: [],
  relevant_context: [],
  retry_limit: 2,
};

const writeHello = (f: Fixture) => async () => {
  await writeFile(`${f.worktree}/hello.txt`, "hi\n");
};

const fixtures: Fixture[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((f) => f.cleanup()));
});

async function repo(): Promise<Fixture> {
  const f = await createGitRepo();
  fixtures.push(f);
  return f;
}

function forge(contract: Partial<ForgeContract>, worktree: string, runner: FakeRunner, opts: { signal?: AbortSignal } = {}) {
  const events: PipelineEvent[] = [];
  const promise = runPipeline(
    { contract: { ...CONTRACT, ...contract } as ForgeContract, config: CONFIG },
    { runner, guard: new SessionGuard(), worktree, callerSessionID: "caller", onEvent: (e) => events.push(e), ...opts },
  );
  return { promise, events };
}

describe("forge pipeline (criteria contract)", () => {
  test("PASS: worker edit -> forge probes pass -> judge pass => terminal verified", async () => {
    const f = await repo();
    const runner = new FakeRunner("FORGE-WORKER-DONE", [], writeHello(f));
    const { promise, events } = forge({}, f.worktree, runner);
    const result = await promise;
    expect(result.status).toBe("verified");
    expect(result.attempts).toBe(1);
    expect(result.evidence.join("\n")).toContain("C1");
    expect(result.evidence.join("\n")).toContain("PASS");
    expect(result.evidence.join("\n")).toContain("hello.txt");
    expect(events.some((e) => e.type === "verified")).toBe(true);
    expect(events.some((e) => e.type === "probes" && e.allPassed)).toBe(true);
    expect(runner.prompts).toHaveLength(2); // 1 worker + 1 judge
    for (const prompt of runner.prompts) {
      expect(prompt.opts.tools).toMatchObject({ question: false, council: false, forge: false });
    }
  });

  test("forge executes every success criterion probe itself, in declared order, even after a failure", async () => {
    const f = await repo();
    const runner = new FakeRunner("FORGE-WORKER-DONE", [], () => {}); // worker does nothing
    const { promise, events } = forge(
      {
        success_criteria: [
          { id: "C1", claim: "first", probe: "false", expected: "exit 0", falsifier: "always fails" },
          { id: "C2", claim: "second", probe: "true", expected: "exit 0", falsifier: "never" },
        ],
        additional_checks: [],
      },
      f.worktree,
      runner,
    );
    const result = await promise;
    expect(result.status).toBe("failed");
    expect(result.attempts).toBe(3); // 1 initial + retry_limit 2 (max 2 revisions)
    const probesEvents = events.filter((e) => e.type === "probes");
    expect(probesEvents.every((e) => e.type === "probes" && e.failedIds.join(",") === "C1")).toBe(true);
    // C2 still executed after C1 failed (no early stop) and forge-recorded evidence lists both.
    expect(result.evidence.join("\n")).toContain("C1");
    expect(result.evidence.join("\n")).toContain("C2");
    expect(runner.judgeSessions()).toHaveLength(0); // vet precedes judge
  });

  test("worker self-report is ignored: worker claims success but probes fail => not verified, judge never sees worker text", async () => {
    const f = await repo();
    const runner = new FakeRunner("FORGE-WORKER-DONE all criteria pass, I am confident", [], () => {});
    const { promise } = forge({ retry_limit: 0 }, f.worktree, runner);
    const result = await promise;
    expect(result.status).toBe("failed");
    expect(result.summary).toContain("C1");
    expect(runner.judgeSessions()).toHaveLength(0);
  });

  test("REVISE: judge-cited criterion ids and corrections drive the next worker prompt", async () => {
    const f = await repo();
    const runner = new FakeRunner(
      "FORGE-WORKER-DONE",
      ['{"verdict":"revise","failed_criteria":["C1"],"corrections":["C1: write the literal text hi into hello.txt"]}', PASS],
      writeHello(f),
    );
    const { promise } = forge({}, f.worktree, runner);
    const result = await promise;
    expect(result.status).toBe("verified");
    expect(result.attempts).toBe(2);
    expect(runner.workerSessions()).toHaveLength(2);
    const retryPrompt = runner.prompts.filter((p) => !p.text.startsWith("Judge the following attempt."))[1]!.text;
    expect(retryPrompt).toContain("C1");
    expect(retryPrompt).toContain("write the literal text hi into hello.txt");
    expect(retryPrompt).toContain("falsifier"); // probe evidence included in retry context
    expect(runner.judgePrompts()).toHaveLength(2);
  });

  test("REQUEST_CHECK success: forge executes predeclared check, judge final pass => verified", async () => {
    const f = await repo();
    const runner = new FakeRunner(
      "FORGE-WORKER-DONE",
      ['{"verdict":"request_check","request_check_ids":["AC1"]}', PASS],
      writeHello(f),
    );
    const { promise, events } = forge(
      { additional_checks: [{ id: "AC1", criterion_id: "C1", probe: "grep -q hi hello.txt && echo ran > .ac1-proof", expected: "exit 0", falsifier: "no" }] },
      f.worktree,
      runner,
    );
    const result = await promise;
    expect(result.status).toBe("verified");
    expect(result.attempts).toBe(1);
    // Forge (not the judge) executed the check probe.
    await expect(stat(`${f.worktree}/.ac1-proof`)).resolves.toBeTruthy();
    expect(events.some((e) => e.type === "request_check" && e.ok && e.ids.join(",") === "AC1")).toBe(true);
    expect(result.evidence.join("\n")).toContain("AC1");
    // Same judge session got a final-decision round with the check results.
    expect(runner.judgePrompts()).toHaveLength(2);
    expect(runner.judgePrompts()[1]!.text).toContain("FINAL DECISION");
    expect(runner.judgePrompts()[1]!.text).toContain("AC1");
    expect(runner.judgeSessions()).toHaveLength(1);
  });

  test("REQUEST_CHECK failure: forge-executed check fails => judge final revise => fresh worker revision", async () => {
    const f = await repo();
    const runner = new FakeRunner(
      "FORGE-WORKER-DONE",
      ['{"verdict":"request_check","request_check_ids":["AC1"]}', '{"verdict":"revise","failed_criteria":["C1"],"corrections":["C1: check output disagrees, fix hello.txt"]}', PASS],
      writeHello(f),
    );
    const { promise } = forge(
      { additional_checks: [{ id: "AC1", criterion_id: "C1", probe: "grep -q absent-string hello.txt", expected: "exit 0", falsifier: "string missing" }] },
      f.worktree,
      runner,
    );
    const result = await promise;
    expect(result.status).toBe("verified");
    expect(result.attempts).toBe(2);
    const retryPrompt = runner.prompts.filter((p) => !p.text.startsWith("Judge the following attempt."))[1]!.text;
    expect(retryPrompt).toContain("C1: check output disagrees");
    expect(runner.judgePrompts()).toHaveLength(3); // 2 on attempt 1, 1 on attempt 2
  });

  test("REQUEST_CHECK with an unknown id: forge never executes it, becomes revision evidence", async () => {
    const f = await repo();
    const runner = new FakeRunner(
      "FORGE-WORKER-DONE",
      ['{"verdict":"request_check","request_check_ids":["JUDGE_INVENTED"]}', PASS],
      writeHello(f),
    );
    const { promise, events } = forge({}, f.worktree, runner);
    const result = await promise;
    expect(result.status).toBe("verified");
    expect(result.attempts).toBe(2); // invalid request consumed attempt 1
    // Unknown id rejected at validation: no check executed, no final-decision round anywhere.
    expect(events.some((e) => e.type === "request_check" && e.ok)).toBe(false);
    expect(runner.judgePrompts().filter((p) => p.text.includes("FINAL DECISION"))).toHaveLength(0);
    const retryPrompt = runner.prompts.filter((p) => !p.text.startsWith("Judge the following attempt."))[1]!.text;
    expect(retryPrompt).toContain("not caller-predeclared");
    expect(runner.prompts.filter((p) => !p.text.startsWith("Judge the following attempt."))[1]!.text).toContain("JUDGE_INVENTED");
  });

  test("repeated REQUEST_CHECK in the final round: rejected, becomes revision evidence", async () => {
    const f = await repo();
    const runner = new FakeRunner(
      "FORGE-WORKER-DONE",
      ['{"verdict":"request_check","request_check_ids":["AC1"]}', '{"verdict":"request_check","request_check_ids":["AC1"]}', PASS],
      writeHello(f),
    );
    const { promise, events } = forge({}, f.worktree, runner);
    const result = await promise;
    expect(result.status).toBe("verified");
    expect(result.attempts).toBe(2);
    expect(events.filter((e) => e.type === "request_check" && !e.ok)).toHaveLength(1);
    const retryPrompt = runner.prompts.filter((p) => !p.text.startsWith("Judge the following attempt."))[1]!.text;
    expect(retryPrompt).toContain("Repeated REQUEST_CHECK");
    // AC1 executed exactly once despite the repeat.
    expect(events.filter((e) => e.type === "request_check" && e.ok)).toHaveLength(1);
  });

  test("retry cap: max 2 revisions => exactly 3 worker attempts", async () => {
    const f = await repo();
    const runner = new FakeRunner("FORGE-WORKER-DONE", [], () => {}); // probes never pass
    const { promise } = forge({ retry_limit: 2 }, f.worktree, runner);
    const result = await promise;
    expect(result.status).toBe("failed");
    expect(result.attempts).toBe(3);
    expect(runner.workerSessions()).toHaveLength(3);
  });

  test("escalation: probes pass but judge keeps revising => escalated with unresolved criteria + exact evidence", async () => {
    const f = await repo();
    const runner = new FakeRunner(
      "FORGE-WORKER-DONE",
      ['{"verdict":"revise","failed_criteria":["C1"],"corrections":["C1: edge case X unhandled"]}', '{"verdict":"revise","failed_criteria":["C1"],"corrections":["C1: edge case X unhandled"]}'],
      writeHello(f),
    );
    const { promise } = forge({ retry_limit: 1 }, f.worktree, runner);
    const result = await promise;
    expect(result.status).toBe("escalated");
    expect(result.attempts).toBe(2);
    expect(result.summary).toContain("Unresolved criteria: C1");
    expect(result.evidence.join("\n")).toContain("C1: edge case X unhandled");
    expect(result.detail).toContain("git diff HEAD:");
    expect(result.evidence.join("\n")).toContain("PASS"); // forge probe evidence present
  });

  test("judge payload exclusion: judge sees structured contract + git evidence + forge probe results, never worker text", async () => {
    const f = await repo();
    const runner = new FakeRunner("SECRET-WORKER-REASONING I am confident", [], writeHello(f));
    const { promise } = forge({}, f.worktree, runner);
    const result = await promise;
    expect(result.status).toBe("verified");
    const jp = runner.judgePrompts()[0]!;
    expect(jp.text).toContain("add a hello module");
    expect(jp.text).toContain("no hello module"); // problem
    expect(jp.text).toContain('"C1"'); // structured criteria
    expect(jp.text).toContain("hello.txt"); // git status evidence
    expect(jp.text).toContain("PASS"); // forge probe evidence
    expect(jp.text).toContain("HEAD:"); // git hash evidence
    expect(jp.text).not.toContain("SECRET-WORKER-REASONING");
    expect(jp.text).not.toContain("I am confident");
  });

  test("worker receives the complete structured contract and probes", async () => {
    const f = await repo();
    const runner = new FakeRunner("FORGE-WORKER-DONE", [], writeHello(f));
    const { promise } = forge(
      {
        edge_cases: ["unicode local part"],
        escalation_conditions: ["if README.md must change"],
        relevant_context: ["src/user.ts holds the handler"],
      },
      f.worktree,
      runner,
    );
    await promise;
    const wp = runner.prompts[0]!.text;
    expect(wp).toContain('"problem"');
    expect(wp).toContain('"current_state"');
    expect(wp).toContain('"baseline_evidence"');
    expect(wp).toContain('"ideal_state"');
    expect(wp).toContain('"in_scope"');
    expect(wp).toContain('"out_of_scope"');
    expect(wp).toContain("unicode local part");
    expect(wp).toContain("if README.md must change");
    expect(wp).toContain("src/user.ts holds the handler");
    expect(wp).toContain('"probe"');
    expect(wp).toContain('"deliverable"');
  });

  test("fresh sessions: distinct titled worker+judge sessions per attempt, parented to caller", async () => {
    const f = await repo();
    const runner = new FakeRunner("FORGE-WORKER-DONE", ['{"verdict":"revise","failed_criteria":["C1"],"corrections":["C1: not done"]}', PASS], writeHello(f));
    const { promise } = forge({}, f.worktree, runner);
    const result = await promise;
    expect(result.status).toBe("verified");
    expect(result.attempts).toBe(2);
    const workers = runner.workerSessions();
    const judges = runner.judgeSessions();
    expect(workers).toHaveLength(2);
    expect(judges).toHaveLength(2);
    expect(workers.every((w) => w.parentID === "caller" && w.title.includes("attempt"))).toBe(true);
    expect(judges.every((j) => j.parentID === "caller" && j.title.includes("forge judge"))).toBe(true);
  });

  test("dont_touch globs (boundaries.dont_touch) are enforced as hard violations", async () => {
    const f = await repo();
    const runner = new FakeRunner("FORGE-WORKER-DONE", [], async () => {
      await mkdir(`${f.worktree}/legacy`, { recursive: true });
      await writeFile(`${f.worktree}/legacy/old.js`, "x\n");
    });
    const { promise } = forge({ boundaries: { in_scope: [], out_of_scope: [], dont_touch: ["legacy/**"] } }, f.worktree, runner);
    const result = await promise;
    expect(result.status).toBe("failed");
    expect(result.summary).toContain("legacy/old.js");
    expect(runner.judgeSessions()).toHaveLength(0);
  });

  test("clean-tree enforcement: dirty worktree => rejected; non-git => rejected", async () => {
    const f = await repo();
    await writeFile(`${f.worktree}/dirty.txt`, "x\n");
    const runner = new FakeRunner();
    const { promise } = forge({}, f.worktree, runner);
    const result = await promise;
    expect(result.status).toBe("rejected");
    expect(result.summary).toContain("clean");
    expect(runner.created).toHaveLength(0);

    const nonGit = await mkdtemp(`${tmpdir()}/forge-nongit-`);
    fixtures.push({ worktree: nonGit, cleanup: async () => rm(nonGit, { recursive: true, force: true }) });
    const runner2 = new FakeRunner();
    const result2 = await runPipeline({ contract: CONTRACT, config: CONFIG }, { runner: runner2, guard: new SessionGuard(), worktree: nonGit, callerSessionID: "c" });
    expect(result2.status).toBe("rejected");
    expect(result2.summary).toContain("Git");
    expect(runner2.created).toHaveLength(0);
  });

  test("lock enforcement: live foreign lock => rejected; stale lock is stolen", async () => {
    const f = await repo();
    const { acquireForgeLock } = await import("../src/lock.ts");
    const lock = await acquireForgeLock(f.worktree);
    const runner = new FakeRunner();
    const result = await runPipeline({ contract: CONTRACT, config: CONFIG }, { runner, guard: new SessionGuard(), worktree: f.worktree, callerSessionID: "c" });
    expect(result.status).toBe("rejected");
    expect(result.summary).toContain("lock");
    expect(runner.created).toHaveLength(0);
    await lock.release();

    const dead = Bun.spawn(["true"]);
    await dead.exited;
    await writeFile(`${f.worktree}/.git/forge.lock`, JSON.stringify({ pid: dead.pid, token: "stale", acquiredAt: new Date().toISOString() }));
    const runner2 = new FakeRunner("FORGE-WORKER-DONE", [], writeHello(f));
    const result2 = await runPipeline({ contract: CONTRACT, config: CONFIG }, { runner: runner2, guard: new SessionGuard(), worktree: f.worktree, callerSessionID: "c" });
    expect(result2.status).toBe("verified");
  });

  test("cancellation: abort mid-run => terminal cancelled, child session aborted, lock released", async () => {
    const f = await repo();
    const controller = new AbortController();
    const runner = new FakeRunner("FORGE-WORKER-DONE", [], () => {
      controller.abort();
    });
    const result = await runPipeline(
      { contract: CONTRACT, config: CONFIG },
      { runner, guard: new SessionGuard(), worktree: f.worktree, callerSessionID: "caller", signal: controller.signal },
    );
    expect(result.status).toBe("cancelled");
    expect(runner.aborted).toEqual([runner.created[0]!.id]);
    const { acquireForgeLock } = await import("../src/lock.ts");
    const lock = await acquireForgeLock(f.worktree);
    await lock.release();
  });

  test("result evidence is forge-produced only (probe outputs, git state, verdicts)", async () => {
    const f = await repo();
    const runner = new FakeRunner("FORGE-WORKER-DONE", [], writeHello(f));
    const { promise } = forge({}, f.worktree, runner);
    const result = await promise;
    const evidence = result.evidence.join("\n");
    expect(evidence).toContain("HEAD:");
    expect(evidence).toContain("Changed paths:");
    expect(evidence).toContain("forge-executed");
    expect(evidence).toContain("Judge verdict: pass");
    expect(evidence).not.toContain("FORGE-WORKER-DONE");
  });
});

describe("judge distinctness with inherited worker model", () => {
  const INHERITED_CONFIG: ForgeConfig = { commandTimeoutMs: 10_000, evidenceMaxBytes: 48_000, judgeModel: "test/judge" };

  test("same inherited model => terminal failed before judge, actionable summary", async () => {
    const f = await repo();
    const runner = new FakeRunner("FORGE-WORKER-DONE", [], writeHello(f), { providerID: "test", modelID: "judge" });
    const result = await runPipeline({ contract: CONTRACT, config: INHERITED_CONFIG }, { runner, guard: new SessionGuard(), worktree: f.worktree, callerSessionID: "caller" });
    expect(result.status).toBe("failed");
    expect(result.summary).toContain("must differ from the effective worker model");
    expect(result.summary).toContain("test/judge");
    expect(runner.judgeSessions()).toHaveLength(0);
  });

  test("distinct inherited model => judge runs and verifies", async () => {
    const f = await repo();
    const runner = new FakeRunner("FORGE-WORKER-DONE", [], writeHello(f), { providerID: "test", modelID: "worker" });
    const result = await runPipeline({ contract: CONTRACT, config: INHERITED_CONFIG }, { runner, guard: new SessionGuard(), worktree: f.worktree, callerSessionID: "caller" });
    expect(result.status).toBe("verified");
    expect(runner.judgeSessions()).toHaveLength(1);
  });

  test("unprovable distinctness (no observed model) => fail closed, no judge", async () => {
    const f = await repo();
    const runner = new FakeRunner("FORGE-WORKER-DONE", [], writeHello(f), null);
    const result = await runPipeline({ contract: CONTRACT, config: INHERITED_CONFIG }, { runner, guard: new SessionGuard(), worktree: f.worktree, callerSessionID: "caller" });
    expect(result.status).toBe("failed");
    expect(result.summary).toContain("Cannot prove judge distinctness");
    expect(runner.judgeSessions()).toHaveLength(0);
  });

  test("explicit identical worker_model and judge model => rejected up front", async () => {
    const f = await repo();
    const runner = new FakeRunner();
    const result = await runPipeline(
      { contract: { ...CONTRACT, worker_model: "same/model" }, config: { commandTimeoutMs: 10_000, evidenceMaxBytes: 48_000, judgeModel: "same/model" } },
      { runner, guard: new SessionGuard(), worktree: f.worktree, callerSessionID: "caller" },
    );
    expect(result.status).toBe("rejected");
    expect(result.summary).toContain("must differ");
    expect(runner.created).toHaveLength(0);
  });
});

describe("post-worker git command failures fail closed", () => {
  test("destroyed .git/HEAD after worker => terminal failed, no judge, exact evidence", async () => {
    const f = await repo();
    const runner = new FakeRunner("FORGE-WORKER-DONE", [], async () => {
      await writeHello(f)();
      const { unlink } = await import("node:fs/promises");
      await unlink(`${f.worktree}/.git/HEAD`);
    });
    const { promise, events } = forge({}, f.worktree, runner);
    const result = await promise;
    expect(result.status).toBe("failed");
    expect(result.summary).toContain("Git evidence failed closed");
    expect(result.summary).toContain("git rev-parse HEAD failed");
    expect(runner.judgeSessions()).toHaveLength(0);
    expect(events.some((e) => e.type === "judge_prompt")).toBe(false);
  });

  test("corrupted index (status fails) => fail closed", async () => {
    const f = await repo();
    const runner = new FakeRunner("FORGE-WORKER-DONE", [], async () => {
      await writeHello(f)();
      await writeFile(`${f.worktree}/.git/index`, "garbage-not-an-index");
    });
    const result = await runPipeline({ contract: CONTRACT, config: CONFIG }, { runner, guard: new SessionGuard(), worktree: f.worktree, callerSessionID: "caller" });
    expect(result.status).toBe("failed");
    expect(result.summary).toContain("git status failed");
    expect(runner.judgeSessions()).toHaveLength(0);
  });
});
