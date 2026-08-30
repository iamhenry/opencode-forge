/**
 * Probe runner. Forge itself executes ONLY contract-declared probes
 * (success_criteria + predeclared additional_checks) — never worker- or
 * judge-authored shell. Every probe runs, in declared order, each with a
 * timeout and cancellation support. Output is capped.
 */

export type ProbeSpec = {
  id: string;
  probe: string;
  expected: string;
  falsifier: string;
};

export type ProbeResult = ProbeSpec & {
  ok: boolean;
  code: number | null;
  output: string;
  timedOut: boolean;
  durationMs: number;
};

export type VerifyOutcome = {
  command: string;
  ok: boolean;
  code: number | null;
  output: string;
  timedOut: boolean;
  durationMs: number;
};

function capOutput(text: string, maxBytes = 16_000): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  return Buffer.from(buf.subarray(0, maxBytes)).toString("utf8") + "\n[...forge: probe output truncated]";
}

export async function runVerificationCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<VerifyOutcome> {
  const started = Date.now();
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let timedOut = false;
  try {
    const proc = Bun.spawn(["bash", "-c", command], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", signal: combined });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    if (timeout.aborted && !signal?.aborted) timedOut = true;
    return {
      command,
      ok: code === 0,
      code,
      output: capOutput((stdout + stderr).trim()),
      timedOut,
      durationMs: Date.now() - started,
    };
  } catch (e) {
    const aborted = (e as Error)?.name === "AbortError" || signal?.aborted;
    if (aborted) throw e; // caller cancellation propagates; timeouts are a normal failure
    return { command, ok: false, code: null, output: capOutput(String(e)), timedOut: false, durationMs: Date.now() - started };
  }
}

/**
 * Execute EVERY probe, in declared order — results are recorded per probe id
 * so failed criteria can be cited individually. (No early stop: the judge and
 * the retry prompt need the full per-criterion picture.)
 */
export async function runProbes(
  specs: ProbeSpec[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  for (const spec of specs) {
    const r = await runVerificationCommand(spec.probe, cwd, timeoutMs, signal);
    results.push({ ...spec, ok: r.ok, code: r.code, output: r.output, timedOut: r.timedOut, durationMs: r.durationMs });
    if (signal?.aborted) break;
  }
  return results;
}

/** Forge-formatted probe evidence (fed to the judge and returned to the caller). */
export function formatProbeResults(results: ProbeResult[], label: (spec: ProbeSpec) => string = (s) => s.id): string {
  if (results.length === 0) return "(no probes executed)";
  return results
    .map((r) => {
      const status = r.ok ? "PASS" : r.timedOut ? "TIMEOUT" : `FAIL (exit ${r.code ?? "?"})`;
      return [
        `probe ${label(r)} — ${status} in ${r.durationMs}ms`,
        `  $ ${r.probe}`,
        `  expected: ${r.expected}`,
        `  falsifier: ${r.falsifier}`,
        `  output: ${r.output.split("\n").join("\n    ")}`,
      ].join("\n");
    })
    .join("\n");
}
