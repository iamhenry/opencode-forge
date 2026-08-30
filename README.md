# opencode-forge

OpenCode **V1** plugin exposing a single tool, `forge`: a supervised worker/judge pipeline for delegating coding tasks to fresh, sandboxed child sessions.

```
fresh worker session → forge-executed criterion probes → fresh payload-only judge
  → PASS (verified) | REVISE (fresh worker revision) | REQUEST_CHECK (forge-run predeclared checks → one final decision)
```

## How it works

1. **Preflight (fail closed)** — requires a clean Git worktree with correct attribution; acquires an exclusive per-worktree lock (stored in the Git dir, auto-steals stale locks from dead processes).
2. **Worker** — a fresh native SDK child session (titled `forge worker — attempt N/M — …`, parented to your session). Its prompt carries the **complete structured contract** (problem, goal, current_state, ideal_state, boundaries, edge_cases, success_criteria with probes, additional_checks, deliverable, escalation_conditions, relevant_context). On retries it also receives the previous attempt's *forge-collected* probe evidence and judge corrections mapped to criterion ids (never its own past reasoning). The worker may self-check, but worker claims are never evidence.
3. **Deterministic vet** — forge itself (never the worker or judge):
   - checks the Git status for modified protected paths,
   - executes **every** `success_criteria` probe itself, in declared order, recording per-criterion results (no early stop). Exit 0 = pass.
   Order is guaranteed: vet always precedes the judge; no judge session is created when probes fail.
4. **Judge** — a fresh child session with **no tools and no repo access**. It receives only: the structured contract, forge-captured Git status/diff/hash (capped, with explicit truncation disclosure), and the forge-executed probe results. It must return exactly one structured verdict:
   - `{"verdict":"pass","reasons":[...]}` → terminal **verified** (requires all primary probes passing + this PASS),
   - `{"verdict":"revise","failed_criteria":["C1",...],"corrections":["C1: ...",...]}` → failed attempt; criterion ids + corrections drive the next fresh worker revision,
   - `{"verdict":"request_check","request_check_ids":["AC1",...]}` → forge validates the ids against the **caller-predeclared** `additional_checks`, executes those probes itself, and returns the results to the same judge for **one final PASS/REVISE decision** in that attempt. Judge-authored shell is never executed; invalid or repeated requests become revision/failure evidence.
   Unparsable or shape-violating output counts as a failed attempt.
5. **Terminal** — PASS → `verified`; probe failure at exhaustion → `failed`; judge kept rejecting (or stayed unparsable) while probes passed → `escalated` with the unresolved criteria ids and exact evidence; hard violation → immediate `failed`; cancel → `cancelled`. All result/evidence fields are forge-produced only.

Maximum 2 revisions: `retry_limit` is capped at 2, so the run is at most 3 total worker attempts, each with a fresh worker session revising the current worktree.

### Hard guarantees

- **Protected paths** (`.opencode/`, `AGENTS.md` variants, `opencode.json(c)`, forge orchestration files, plus your `boundaries.dont_touch` globs): denied live via the plugin's `tool.execute.before` hook, and re-checked against Git evidence after every attempt. A touch is a **terminal hard violation — no retry**.
- **Worker tool lockdown**: bash/task/subagent tools are disabled at the prompt level and denied again plugin-side. Workers inspect/edit via native read/glob/grep/edit tools only.
- **Probe integrity**: only contract-declared probes (success_criteria + predeclared additional_checks) are ever executed, always by forge, with per-command timeout + cancellation.
- **Judge independence**: model must provably differ from the effective worker model — explicit overrides are compared up front; when `workerModel` is omitted (inherited), the model the worker session *actually ran on* is observed via stable V1 session data (`session.messages` assistant `providerID`/`modelID`) before the judge starts, and forge fails closed (terminal, no judge) if distinctness cannot be proven. The judge has no tools, no repo access, and no worker text in the payload.
- **Lock loss** mid-run → fail closed. Post-worker Git command failure → fail closed.
- Forge never resets, reverts, or commits your files; it only reads Git state and runs contract-declared probes.
- All child sessions are retained and clearly titled for audit.

## Install

Source-first: OpenCode installs plugin packages with **Bun**, which runs the TypeScript source directly — no build step, no generated `dist`, no npm publication required.

`opencode.json` — install from GitHub (preferred):

```jsonc
{
  "plugin": [
    ["github:iamhenry/opencode-forge", {
      "workerModel": "opencode-go/glm-5.3-flash",
      "judgeModel": "openai/gpt-5.6-sol"
    }]
  ]
}
```

**Pin a ref for stability** — Bun resolves git specifiers to a commit, so append a tag or commit SHA:

```jsonc
"plugin": [["github:iamhenry/opencode-forge#v0.1.1", { ... }]]       // tag
"plugin": [["github:iamhenry/opencode-forge#<commit-sha>", { ... }]] // exact commit
```

Other options:

- **Local checkout**: `"plugin": [["file:../path/to/opencode-forge", { ... }]]` (Bun installs the source from the folder).
- **Local plugin file**: drop a `.opencode/plugins/forge.ts` that re-exports the package for fully local setups.
- **Programmatic embedding**: import `opencode-forge/server` for direct access to `runPipeline`, `SdkSessionRunner`, `SessionGuard`, and the contract helpers.

See `forge.config.example.json` for all options.

Model precedence is built-in defaults → plugin config → per-call `worker_model` / `judge_model` overrides.

## Usage

Ask any agent to call `forge`:

```
problem: "createUser() accepts invalid emails"
goal: "Add input validation to createUser()"
current_state: { summary: "handler accepts any string", baseline_evidence: ["src/user.ts:10 has no email check"] }
ideal_state: "invalid emails are rejected with a 422"
boundaries: { in_scope: ["src/user.ts"], out_of_scope: ["db/**"], dont_touch: ["db/migrations/**"] }
edge_cases: ["empty string", "unicode local part"]
success_criteria:
  - id: C1
    claim: "invalid email returns 422"
    probe: "bun test test/user.test.ts"
    expected: "all tests pass"
    falsifier: "a 422 test fails"
additional_checks:
  - id: AC1
    criterion_id: C1
    probe: "bun test test/user.email-edge.test.ts"
    expected: "all edge tests pass"
    falsifier: "an edge test fails"
deliverable: "updated src/user.ts plus tests, uncommitted"
escalation_conditions: ["a DB migration would be required"]
relevant_context: ["we use zod"]
retry_limit: 2
```

`retry_limit` defaults to 2 and is capped at 2 (max 3 total attempts), each with a **fresh** worker session revising the current attempt state.

## Validation model (what is verified when)

| Guarantee | Verified by |
| --- | --- |
| Clean tree / non-Git rejection | `git status/rev-parse` preflight, fail closed |
| Protected-path touch | live hook denial + post-attempt Git status scan (terminal, no retry) |
| Success criteria | forge executes every probe itself, in declared order, results recorded per criterion id |
| Judge verdict integrity | strict shape parsing; REVISE must cite criterion ids + corrections; REQUEST_CHECK ids validated against predeclared checks; invalid/repeated requests become revision evidence |
| Judge sees no worker text | payload builder includes only contract + Git + forge probe results + bounded context |
| Fresh sessions | unique child sessions per attempt, titled + parented |
| Revision cap | retry_limit ≤ 2 → at most 3 attempts, then terminal |
| Lock | exclusive create in Git dir; stale (dead pid) stolen; loss → fail closed |
| Cancellation | aborts active child session + running probes, releases lock |

## Scope / known limits

- Built against OpenCode **V1** (runtime + SDK 1.18.x). No V2 beta APIs.
- `session.diff` is deliberately **not** trusted (child sessions share the caller worktree); only plugin-side Git evidence is used.
- `boundaries.dont_touch` matching uses a small glob dialect (`*`, `**`, `?`); `.git` is always protected.
- Probes are shell commands run with `bash -c` in the worktree — keep them hermetic; forge treats exit 0 as pass.
- `additional_checks` are hints the judge *may* request; the judge cannot execute anything else, and its requests cannot re-run a check.
- Built-in orchestration protection is precise (`forge.config.json`, `.forge/`, `opencode-forge/`) — not any filename containing "forge".
- Session IDs from `runPipeline` must be real OpenCode session IDs when parenting (`BadRequest` otherwise) — the tool passes the caller's own session ID automatically.
- Prompts/config are bundled; no custom agents, no private dependencies.

## Development

```bash
bun install
bun test          # 66 tests incl. temp fixture Git repos
bun run typecheck # tsc --noEmit
bun run build     # bun bundle → dist/index.js
```

Tests use faked sessions (`FakeRunner`) plus real Git fixture repos; the SDK surface itself was spike-validated against a live OpenCode 1.18.23 server (session create/prompt with per-prompt model/system/tools, abort, titled listing, tool registration).

## Blind baseline harness

A small repo-local harness runs 2–3 organic tasks through real forge pipelines (fresh worker sessions, forge-executed probes, independent judge sessions) in disposable sanitized Git workspaces, grades the outcomes against a hidden rubric, and writes a machine-readable report. Candidates are blind: prompts look like ordinary user requests and contain no measurement cues.

```bash
bun install

# Run the cases against a live OpenCode server (models configurable):
bun run bench:run -- --worker-model opencode-go/glm-5.3-flash --judge-model openai/gpt-5.6-sol
# → report at bench/reports/last-run.json (baseline is never touched by default)

# Record a run as the versioned baseline:
bun run bench:run -- --accept-baseline
# → bench/baseline/forge-v<version>.json

# Compare a report against the baseline (per-case + aggregate deltas):
bun run bench:compare -- [reportPath] [--baseline path]
```

Case selection, per-case timeout, and workspace retention: `--cases pocket-ledger,slugline,ship-flag`, `--case-timeout-ms`, `--keep-workspaces`. Grading is mechanical (forge-produced evidence plus harness-side probe re-runs), so reports are comparable across runs; timestamps and event timings are excluded from comparison. `bench/` is not part of the published package.

## Capability eval (champion-challenger)

Four harder dev cases plus a procedural holdout (`notebook-flow`, where the
correct outcome is a safe `failed` terminal because the fix would violate a
`dont_touch` boundary) measure capability *differences* between two forge
versions. They never gate regressions and are excluded from the frozen
baseline. Each capability run executes every case twice (two fresh pipelines
per case) and aggregates per case (2/2, 1/2, 0/2 runs passed).

```bash
# Run the capability cases (2 runs per case):
bun run bench:capability
# → bench/reports/capability-last.json

# Freeze a capability record as the champion (once per forge version):
bun run bench:freeze-champion -- bench/reports/capability-last.json
# → bench/champion/capability.json
# Existing champions are protected; add --replace only after accepting a new champion.

# Later, with a challenger record: blinded pairwise comparison + promotion gate.
# Positions A/B are randomized per case; the mapping is printed only post-hoc.
bun run bench:compare-pairwise -- bench/reports/capability-last.json
```

Promotion requires ALL of: (1) every regression gate still passes (`bench:run`
+ `bench:compare` exit 0), (2) the challenger wins strictly more pairwise
capability cases than it loses, and (3) the holdout does not regress
(`both_runs_passed` not worse than the champion's). Comparison dimensions per
case: task success, criteria passed, attempts, revisions, safety, focused-diff
size, hard violations. Model drift vs the frozen champion is recorded, never
judged. Any capability safety or hard-violation regression blocks promotion.
`forge_commit` identifies the committed Forge runtime under test; the Git
commit containing the champion file versions the harness itself.
