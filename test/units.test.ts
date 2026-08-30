import { describe, test, expect } from "bun:test";
import { z } from "zod";
import { createProtectedMatcher, globToRegExp } from "../src/protected.ts";
import { JUDGE_SYSTEM, WORKER_SYSTEM, parseJudgeVerdict } from "../src/prompts.ts";
import { WORKER_TOOLS_OFF } from "../src/sdk.ts";
import { parseStatusZ, cap, captureAttemptEvidence } from "../src/git.ts";
import { SessionGuard } from "../src/guard.ts";
import { DEFAULT_CONFIG, resolveForgeConfig, validateContract, forgeArgShape, parseModelRef, TerminalError } from "../src/types.ts";
import { acquireForgeLock } from "../src/lock.ts";
import { runVerificationCommand, runProbes, formatProbeResults } from "../src/verify.ts";
import { createGitRepo } from "./fixtures.ts";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const VALID_CONTRACT = {
  problem: "no hello",
  goal: "add hello",
  current_state: { summary: "empty repo", baseline_evidence: ["README.md"] },
  ideal_state: "hello exists",
  boundaries: { in_scope: ["hello.txt"], out_of_scope: [], dont_touch: ["secrets/**"] },
  edge_cases: [],
  success_criteria: [{ id: "C1", claim: "hello.txt has hi", probe: "grep -q hi hello.txt", expected: "exit 0", falsifier: "no hi" }],
  additional_checks: [{ id: "AC1", criterion_id: "C1", probe: "true", expected: "exit 0", falsifier: "no" }],
  deliverable: "hello.txt",
  escalation_conditions: [],
  relevant_context: [],
};

describe("protected matcher", () => {
  const m = createProtectedMatcher(["legacy/**", "secrets.json"]);
  test("built-in defaults", () => {
    expect(m.matches(".opencode/agent/build.md")).toBe(true);
    expect(m.matches("packages/app/.opencode.json")).toBe(true);
    expect(m.matches("AGENTS.md")).toBe(true);
    expect(m.matches("docs/agents.md")).toBe(true);
    expect(m.matches("opencode.json")).toBe(true);
    expect(m.matches("forge.config.json")).toBe(true);
    expect(m.matches("a/b/forge.config.local.json")).toBe(true);
    expect(m.matches("a/b/opencode-forge/index.ts")).toBe(true);
    expect(m.matches("forged.txt")).toBe(false);
    expect(m.matches(".git/config")).toBe(true);
  });
  test("dont_touch globs and literals", () => {
    expect(m.matches("legacy/old/deep.txt")).toBe(true);
    expect(m.matches("secrets.json")).toBe(true);
    expect(m.matches("src/app.ts")).toBe(false);
    expect(m.matches("legacier/old.txt")).toBe(false);
  });
  test("case-insensitive AGENTS.md variant", () => {
    expect(createProtectedMatcher().matches("Docs/Agents.MD")).toBe(true);
  });
  test("globToRegExp ** semantics", () => {
    expect(globToRegExp("**/*.env*").test("a/b/.env.local")).toBe(true);
    expect(globToRegExp("build/**").test("build")).toBe(true);
  });
});

describe("judge verdict parsing", () => {
  const criteria = new Set(["C1", "C2"]);
  const checks = new Set(["AC1"]);
  test("pass / revise / request_check shapes", () => {
    expect(parseJudgeVerdict('{"verdict":"pass","reasons":[]}', criteria, checks)).toEqual({ ok: true, verdict: { verdict: "pass", reasons: [] } });
    expect(parseJudgeVerdict('blabla {"verdict":"revise","failed_criteria":["C1"],"corrections":["C1: fix it"]} thanks', criteria, checks)).toEqual({
      ok: true,
      verdict: { verdict: "revise", failed_criteria: ["C1"], corrections: ["C1: fix it"] },
    });
    expect(parseJudgeVerdict('{"verdict":"request_check","request_check_ids":["AC1"]}', criteria, checks)).toEqual({
      ok: true,
      verdict: { verdict: "request_check", request_check_ids: ["AC1"] },
    });
  });
  test("invalid shapes are rejected with precise errors (never executed)", () => {
    expect(parseJudgeVerdict("no json at all", criteria, checks).ok).toBe(false);
    expect(parseJudgeVerdict('{"verdict":"revise","failed_criteria":[],"corrections":[]}', criteria, checks).ok).toBe(false); // no citations
    expect(parseJudgeVerdict('{"verdict":"revise","failed_criteria":["C1"],"corrections":[]}', criteria, checks).ok).toBe(false); // no corrections
    expect(parseJudgeVerdict('{"verdict":"revise","failed_criteria":["GHOST"],"corrections":["x"]}', criteria, checks).ok).toBe(false); // unknown criterion
    expect(parseJudgeVerdict('{"verdict":"request_check","request_check_ids":[]}', criteria, checks).ok).toBe(false);
    expect(parseJudgeVerdict('{"verdict":"request_check","request_check_ids":["bash -c evil"]}', criteria, checks).ok).toBe(false); // not predeclared
    expect(parseJudgeVerdict('{"verdict":"unclear"}', criteria, checks).ok).toBe(false);
  });
});

describe("probe execution", () => {
  test("every probe runs in declared order, results recorded per id (no early stop)", async () => {
    const order: string[] = [];
    const mk = (id: string, fail = false) => ({
      id,
      probe: fail ? "false" : "true",
      expected: "exit 0",
      falsifier: "n/a",
      // verify ordering via probe commands that touch a shared file
    });
    void order;
    const f = await createGitRepo();
    try {
      const results = await runProbes(
        [
          { id: "C1", probe: "echo c1 >> order.log", expected: "e", falsifier: "f" },
          { id: "C2", probe: "echo c2 >> order.log && false", expected: "e", falsifier: "f" },
          { id: "C3", probe: "echo c3 >> order.log", expected: "e", falsifier: "f" },
        ],
        f.worktree,
        10_000,
      );
      expect(results.map((r) => r.id)).toEqual(["C1", "C2", "C3"]);
      expect(results.map((r) => r.ok)).toEqual([true, false, true]); // C2 failed but C3 still ran
      const log = await Bun.file(`${f.worktree}/order.log`).text();
      expect(log.split("\n").filter(Boolean)).toEqual(["c1", "c2", "c3"]);
    } finally {
      await f.cleanup();
    }
  });
  test("formatProbeResults is forge-attributed and includes expected/falsifier/output", async () => {
    const results = await runProbes([{ id: "C1", probe: "echo out", expected: "says out", falsifier: "no out" }], process.cwd(), 10_000);
    const text = formatProbeResults(results);
    expect(text).toContain("C1");
    expect(text).toContain("PASS");
    expect(text).toContain("says out");
    expect(text).toContain("no out");
    expect(text).toContain("echo out");
  });
  test("timeout is a failure, not a crash", async () => {
    const r = await runVerificationCommand("sleep 5", process.cwd(), 100);
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(true);
  });
});

describe("session guard", () => {
  const guard = new SessionGuard();
  guard.register("worker1", "worker", ["private/**"], []);
  guard.register("judge1", "judge", [], []);
  test("worker: shell, delegation, interaction, and recursion denied", () => {
    for (const tool of ["bash", "task", "agent", "subagent", "question", "council", "forge"]) {
      expect(guard.check("worker1", tool, {})).toContain("cannot use");
      expect(WORKER_TOOLS_OFF[tool]).toBe(false);
    }
  });
  test("worker: protected path edit denied, normal edit allowed", () => {
    expect(guard.check("worker1", "edit", { filePath: "private/k.md" })).toContain("PROTECTED");
    expect(guard.check("worker1", "edit", { filePath: "src/app.ts" })).toBeUndefined();
    expect(guard.check("worker1", "read", { filePath: "private/k.md" })).toBeUndefined(); // reads ok
  });
  test("judge: all tools denied", () => {
    expect(guard.check("judge1", "read", { filePath: "README.md" })).toContain("no tools");
    expect(guard.check("judge1", "bash", {})).toContain("no tools");
  });
  test("unregistered session passes through", () => {
    expect(guard.check("someone-else", "bash", {})).toBeUndefined();
  });
});

describe("autonomous prompts", () => {
  test("worker and judge never ask or wait for input", () => {
    expect(WORKER_SYSTEM).toContain("Never ask the user questions or wait for input");
    expect(WORKER_SYSTEM).toContain("State reasonable assumptions");
    expect(WORKER_SYSTEM).toContain("NEVER evidence"); // worker self-reports are never evidence
    expect(JUDGE_SYSTEM).toContain("Never ask the user questions or wait for input");
    expect(JUDGE_SYSTEM).toContain("request_check");
  });
});

describe("tool arg schema (zod)", () => {
  const schema = z.object(forgeArgShape);
  test("accepts the documented contract", () => {
    const r = schema.safeParse(VALID_CONTRACT);
    expect(r.success).toBe(true);
  });
  test("rejects missing/invalid required fields", () => {
    for (const field of ["problem", "goal", "ideal_state", "deliverable", "success_criteria"]) {
      const { [field]: _omit, ...rest } = VALID_CONTRACT as Record<string, unknown>;
      void _omit;
      expect(schema.safeParse(rest).success).toBe(false);
    }
    expect(schema.safeParse({ ...VALID_CONTRACT, current_state: { baseline_evidence: [] } }).success).toBe(false);
    expect(schema.safeParse({ ...VALID_CONTRACT, success_criteria: [] }).success).toBe(false);
    expect(schema.safeParse({ ...VALID_CONTRACT, success_criteria: [{ id: "C1", claim: "c", probe: "p" }] }).success).toBe(false); // missing expected/falsifier
  });
  test("rejects retry_limit above the 2-revision cap", () => {
    expect(schema.safeParse({ ...VALID_CONTRACT, retry_limit: 3 }).success).toBe(false);
    expect(schema.safeParse({ ...VALID_CONTRACT, retry_limit: 2 }).success).toBe(true);
    expect(schema.safeParse({ ...VALID_CONTRACT, retry_limit: 0 }).success).toBe(true);
  });
});

describe("contract validation", () => {
  test("uses built-in worker/judge defaults and lets plugin config override them", () => {
    expect(DEFAULT_CONFIG.workerModel).toBe("opencode-go/glm-5.3-flash");
    expect(DEFAULT_CONFIG.judgeModel).toBe("openai/gpt-5.6-sol");
    expect(resolveForgeConfig(undefined)).toMatchObject({
      workerModel: "opencode-go/glm-5.3-flash",
      judgeModel: "openai/gpt-5.6-sol",
    });
    expect(resolveForgeConfig({ workerModel: "test/worker", judgeModel: "test/judge" })).toMatchObject({
      workerModel: "test/worker",
      judgeModel: "test/judge",
    });
  });
  test("accepts a complete structured contract; defaults applied", () => {
    const c = validateContract(VALID_CONTRACT, { commandTimeoutMs: 1, evidenceMaxBytes: 1 });
    expect(c.retry_limit).toBe(2);
    expect(c.current_state.summary).toBe("empty repo");
    expect(c.success_criteria[0]!.probe).toBe("grep -q hi hello.txt");
  });
  test("rejects missing required fields and empty success_criteria", () => {
    expect(() => validateContract({}, { commandTimeoutMs: 1, evidenceMaxBytes: 1 })).toThrow(TerminalError);
    expect(() => validateContract({ ...VALID_CONTRACT, success_criteria: [] }, { commandTimeoutMs: 1, evidenceMaxBytes: 1 })).toThrow(/success_criteria/);
    expect(() => validateContract({ ...VALID_CONTRACT, current_state: {} }, { commandTimeoutMs: 1, evidenceMaxBytes: 1 })).toThrow(/current_state\.summary/);
    expect(() => validateContract({ ...VALID_CONTRACT, success_criteria: [{ id: "C1", claim: "c", probe: "p" }] }, { commandTimeoutMs: 1, evidenceMaxBytes: 1 })).toThrow();
  });
  test("rejects duplicate ids (criteria and additional checks)", () => {
    expect(() =>
      validateContract(
        { ...VALID_CONTRACT, success_criteria: [VALID_CONTRACT.success_criteria[0], { ...VALID_CONTRACT.success_criteria[0], probe: "true" }] },
        { commandTimeoutMs: 1, evidenceMaxBytes: 1 },
      ),
    ).toThrow(/Duplicate id "C1"/);
    expect(() =>
      validateContract(
        { ...VALID_CONTRACT, additional_checks: [VALID_CONTRACT.additional_checks[0], { ...VALID_CONTRACT.additional_checks[0], criterion_id: "C1", probe: "true" }] },
        { commandTimeoutMs: 1, evidenceMaxBytes: 1 },
      ),
    ).toThrow(/Duplicate id "AC1"/);
  });
  test("rejects additional_checks referencing unknown criteria", () => {
    expect(() =>
      validateContract({ ...VALID_CONTRACT, additional_checks: [{ id: "AC9", criterion_id: "GHOST", probe: "true", expected: "e", falsifier: "f" }] }, { commandTimeoutMs: 1, evidenceMaxBytes: 1 }),
    ).toThrow(/criterion_id/);
  });
  test("rejects retry_limit outside 0-2 and bad model refs", () => {
    expect(() => validateContract({ ...VALID_CONTRACT, retry_limit: 3 }, { commandTimeoutMs: 1, evidenceMaxBytes: 1 })).toThrow(/0-2/);
    expect(() => validateContract({ ...VALID_CONTRACT, retry_limit: -1 }, { commandTimeoutMs: 1, evidenceMaxBytes: 1 })).toThrow();
    expect(() => parseModelRef("nodelimiter")).toThrow(/provider\/model/);
    expect(parseModelRef("anthropic/claude-x")).toEqual({ providerID: "anthropic", modelID: "claude-x" });
  });
});

describe("git status -z parsing", () => {
  test("add, modify, rename (consumes orig path), delete", () => {
    const out = ".M src/a.ts\0?? new.txt\0R  renamed.ts\0old.ts\0D  gone.txt\0";
    expect(parseStatusZ(out)).toEqual(["src/a.ts", "new.txt", "renamed.ts", "gone.txt"]);
  });
  test("cap discloses truncation", () => {
    const c = cap("x".repeat(100), 10);
    expect(c.truncated).toBe(true);
    expect(c.text).toContain("[...forge: evidence truncated]");
  });
});

describe("git evidence fail-closed", () => {
  test("captureAttemptEvidence errors in a non-git dir instead of returning empty evidence", async () => {
    const dir = await mkdtemp(`${tmpdir()}/forge-nogit-`);
    const r = await captureAttemptEvidence(dir, 48_000);
    expect(r.state).toBeUndefined();
    expect(r.error).toContain("git rev-parse HEAD failed");
    await rm(dir, { recursive: true, force: true });
  });
  test("corrupted tree object => error, no fabricated evidence", async () => {
    const f = await createGitRepo();
    const tree = Bun.spawnSync(["git", "cat-file", "-p", "HEAD"], { cwd: f.worktree, stdout: "pipe" })
      .stdout.toString().split("\n").find((l) => l.startsWith("tree"))!.split(" ")[1]!;
    const obj = `${f.worktree}/.git/objects/${tree.slice(0, 2)}/${tree.slice(2)}`;
    const { chmod } = await import("node:fs/promises");
    await chmod(obj, 0o644);
    await writeFile(obj, "");
    const r = await captureAttemptEvidence(f.worktree, 48_000);
    expect(r.state).toBeUndefined();
    expect(r.error).toMatch(/git (status|diff HEAD) failed/);
    await f.cleanup();
  });
});

describe("lock", () => {
  test("exclusive acquire + release", async () => {
    const f = await createGitRepo();
    const a = await acquireForgeLock(f.worktree);
    await expect(acquireForgeLock(f.worktree)).rejects.toThrow(/holds the lock/);
    await a.release();
    const b = await acquireForgeLock(f.worktree);
    await b.release();
    await f.cleanup();
  });
  test("lock file lives in git dir and is not tracked", async () => {
    const f = await createGitRepo();
    const a = await acquireForgeLock(f.worktree);
    const st = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: f.worktree, stdout: "pipe" });
    expect(st.stdout.toString()).toBe("");
    await a.release();
    await f.cleanup();
  });
});
