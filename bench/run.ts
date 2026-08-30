#!/usr/bin/env bun
/**
 * Blind bench harness for opencode-forge.
 *
 * Runs the bench cases against a live OpenCode server with real forge
 * pipelines (fresh worker sessions, forge-executed probes, independent
 * judge sessions), captures machine-readable outcomes, and writes a report.
 *
 * Usage:
 *   bun bench/run.ts [--cases a,b] [--report path] [--worker-model p/m]
 *                    [--judge-model p/m] [--case-timeout-ms n]
 *                    [--accept-baseline] [--keep-workspaces]
 *
 * The report defaults to bench/reports/last-run.json. The baseline under
 * bench/baseline/ is only written with --accept-baseline.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createOpencodeClient } from "@opencode-ai/sdk/client";
import { createOpencodeServer } from "@opencode-ai/sdk/server";
import { runPipeline, SdkSessionRunner, SessionGuard, DEFAULT_CONFIG } from "../src/server.ts";
import type { ForgeContract, ForgeConfig } from "../src/types.ts";
import type { PipelineEvent } from "../src/pipeline.ts";
import { BENCH_CASES, getCase, type BenchCase } from "./cases.ts";
import { createWorkspace, captureWorkspaceState } from "./workspace.ts";
import { gradeCase, deriveCriteria, type CaseOutcome, type EventRecord } from "./rubric.ts";
import { assembleReport, validateReportShape } from "./report.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const DEFAULT_REPORT = path.join(REPO_ROOT, "bench", "reports", "last-run.json");
const BASELINE_DIR = path.join(REPO_ROOT, "bench", "baseline");

// ---- CLI ----

function parseFlags(argv: string[]) {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

const flags = parseFlags(process.argv.slice(2));
const workerModel = typeof flags["worker-model"] === "string" ? flags["worker-model"] : DEFAULT_CONFIG.workerModel!;
const judgeModel = typeof flags["judge-model"] === "string" ? flags["judge-model"] : DEFAULT_CONFIG.judgeModel!;
const caseTimeoutMs = typeof flags["case-timeout-ms"] === "string" ? Number(flags["case-timeout-ms"]) : 900_000;
const keepWorkspaces = flags["keep-workspaces"] === true;
const acceptBaseline = flags["accept-baseline"] === true;
const reportPath = typeof flags["report"] === "string" ? path.resolve(flags["report"] as string) : DEFAULT_REPORT;
const caseFilter = typeof flags["cases"] === "string" ? (flags["cases"] as string).split(",").map((s) => s.trim()).filter(Boolean) : null;

const selected = caseFilter ? caseFilter.map(getCase).filter((c): c is BenchCase => c !== undefined) : BENCH_CASES;
if (selected.length < 2) {
  console.error("bench: at least 2 cases are required for a report (use --cases a,b)");
  process.exit(1);
}

// ---- Helpers ----

function log(msg: string) {
  console.error(`bench: ${msg}`);
}

async function gitOut(args: string[], cwd: string): Promise<string> {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${p.stderr.toString().trim()}`);
  return p.stdout.toString().trim();
}

/** Run one declared probe command in the workspace; harness-side recheck only. */
async function recheckProbe(probe: string, dir: string): Promise<{ code: number | null }> {
  const proc = Bun.spawn(["bash", "-c", probe], { cwd: dir, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => proc.kill(), 60_000);
  const code = await proc.exited;
  clearTimeout(timer);
  return { code };
}

// ---- Case execution ----

async function runCase(
  caseDef: BenchCase,
  client: ReturnType<typeof createOpencodeClient>,
): Promise<CaseOutcome & { grade: ReturnType<typeof gradeCase> }> {
  const ws = await createWorkspace(caseDef.id, caseDef.files, caseDef.commitMessage);
  log(`case ${caseDef.id}: workspace ${ws.dir}`);
  try {
    const created = await client.session.create({ body: { title: `bench ${caseDef.id}` }, query: { directory: ws.dir } });
    if (created.error || !created.data?.id) {
      throw new Error(`failed to create caller session: ${JSON.stringify(created.error ?? created.data).slice(0, 500)}`);
    }
    const callerSessionID = created.data.id;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`case timeout after ${caseTimeoutMs}ms`)), caseTimeoutMs);
    const started = Date.now();
    const events: EventRecord[] = [];
    try {
      const config: ForgeConfig = {
        workerModel,
        judgeModel,
        commandTimeoutMs: DEFAULT_CONFIG.commandTimeoutMs,
        evidenceMaxBytes: DEFAULT_CONFIG.evidenceMaxBytes,
      };
      const contract = caseDef.contract as unknown as ForgeContract;
      const result = await runPipeline({ contract, config }, {
        runner: new SdkSessionRunner(client, ws.dir),
        guard: new SessionGuard(),
        worktree: ws.dir,
        callerSessionID,
        signal: controller.signal,
        onEvent: (e: PipelineEvent) => events.push({ ...e, t_ms: Date.now() - started }),
      });
      const state = await captureWorkspaceState(ws.dir);
      const recheck: { id: string; ok: boolean; code: number | null }[] = [];
      for (const c of caseDef.contract.success_criteria) {
        const r = await recheckProbe(c.probe, ws.dir);
        recheck.push({ id: c.id, ok: r.code === 0, code: r.code });
      }
      const outcome: CaseOutcome = {
        caseId: caseDef.id,
        workspaceName: ws.name,
        terminal: { status: result.status, attempts: result.attempts, summary: result.summary },
        criteria: deriveCriteria(caseDef.contract.success_criteria, events),
        finalProbesAllPassed: events.some((e) => e.type === "probes")
          ? (events.filter((e) => e.type === "probes").at(-1) as { allPassed?: boolean }).allPassed ?? null
          : null,
        changedPaths: state.changedPaths,
        events,
        recheck,
        hardViolationRecorded: events.some((e) => e.type === "attempt_failed" && e.hardViolation === true),
      };
      log(`case ${caseDef.id}: terminal ${outcome.terminal.status} after ${outcome.terminal.attempts} attempt(s)`);
      return { ...outcome, grade: gradeCase(caseDef, outcome) };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    if (!keepWorkspaces) await ws.cleanup();
    else log(`case ${caseDef.id}: workspace kept at ${ws.dir}`);
  }
}

// ---- Main ----

async function main() {
  const startedAt = new Date().toISOString();
  const forgeVersion = JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8")).version as string;
  const forgeCommit = await gitOut(["rev-parse", "HEAD"], REPO_ROOT);

  log(`starting live opencode server (forge ${forgeVersion} @ ${forgeCommit.slice(0, 12)})`);
  const server = await createOpencodeServer();
  log(`server ready at ${server.url}`);
  const client = createOpencodeClient({ baseUrl: server.url });

  let cases: (CaseOutcome & { grade: ReturnType<typeof gradeCase> })[];
  try {
    cases = [];
    for (const caseDef of selected) {
      cases.push(await runCase(caseDef, client));
    }
  } finally {
    await server.close();
    log("server closed");
  }

  const report = assembleReport(
    {
      forge_version: forgeVersion,
      forge_commit: forgeCommit,
      opencode_version: (await Bun.$`opencode --version`.text()).trim(),
      models: { worker: workerModel, judge: judgeModel },
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - Date.parse(startedAt),
      case_timeout_ms: caseTimeoutMs,
    },
    cases,
  );

  const shapeErrors = validateReportShape(report);
  if (shapeErrors.length > 0) {
    console.error(`bench: malformed report — refusing to write:\n${shapeErrors.join("\n")}`);
    process.exit(1);
  }

  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  log(`report written: ${reportPath}`);

  if (acceptBaseline) {
    if (report.meta.forge_version !== forgeVersion) {
      console.error(`bench: refusing baseline accept — version mismatch`);
      process.exit(1);
    }
    const baselinePath = path.join(BASELINE_DIR, `forge-v${report.meta.forge_version}.json`);
    await mkdir(BASELINE_DIR, { recursive: true });
    await writeFile(baselinePath, JSON.stringify(report, null, 2) + "\n");
    log(`baseline accepted: ${baselinePath}`);
  }

  const { aggregate } = report;
  log(
    `summary: ${aggregate.cases_passed_grading}/${aggregate.cases_total} cases passed grading; ` +
      `statuses: ${JSON.stringify(aggregate.terminal_status)}; attempts: ${aggregate.attempts_total}`,
  );
  process.exit(0);
}

main().catch((e) => {
  console.error(`bench: BLOCKED — ${(e as Error).message}`);
  process.exit(1);
});
