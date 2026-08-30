/**
 * Plugin-side Git evidence. session.diff is not authoritative for child
 * sessions sharing the caller worktree, so forge only trusts its own git runs.
 * All path-producing commands use NUL (`-z`) output. Never mutates user files.
 */

export type GitRun = { code: number; stdout: string; stderr: string };

export async function git(args: string[], cwd: string, signal?: AbortSignal): Promise<GitRun> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    signal,
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

export type WorktreeState = {
  headHash: string;
  /** All changed paths (staged, unstaged, untracked, renames both sides), worktree-relative POSIX. */
  changedPaths: string[];
  statusPorcelain: string;
  diffStat: string;
  /** `git diff HEAD` output, capped at maxBytes with explicit truncation disclosure. */
  diff: string;
  diffTruncated: boolean;
};

/** Parse `git status --porcelain=v1 -z --untracked-files=all` entries. */
export function parseStatusZ(out: string): string[] {
  const fields = out.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (entry === "") continue;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    paths.push(path);
    // Renames/copies in -z mode are followed by the orig path as a separate NUL field.
    if (xy.includes("R") || xy.includes("C")) i++;
  }
  return paths;
}

export function cap(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  return {
    text: Buffer.from(buf.subarray(0, maxBytes)).toString("utf8") + "\n[...forge: evidence truncated]",
    truncated: true,
  };
}

/**
 * Capture the current worktree state. Returns null reason-string when the
 * target is not a usable git worktree (forge rejects non-git targets).
 */
export async function captureState(
  worktree: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ state?: WorktreeState; error?: string }> {
  const inside = await git(["rev-parse", "--is-inside-work-tree"], worktree, signal);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    return { error: `Target is not inside a Git worktree (forge requires Git).\n${inside.stderr.trim()}` };
  }
  const toplevel = await git(["rev-parse", "--show-toplevel"], worktree, signal);
  if (toplevel.code !== 0) return { error: `git rev-parse --show-toplevel failed:\n${toplevel.stderr.trim()}` };
  const resolved = toplevel.stdout.trim();
  let expected = worktree;
  try {
    expected = await import("node:fs").then((fs) => fs.promises.realpath(worktree));
  } catch {
    // fall back to the literal path
  }
  if (resolved !== expected) {
    return { error: `Worktree attribution mismatch: session worktree "${worktree}" != git toplevel "${resolved}".` };
  }
  const head = await git(["rev-parse", "HEAD"], worktree, signal);
  if (head.code !== 0) return { error: `git rev-parse HEAD failed (empty repo?):\n${head.stderr.trim()}` };
  const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], worktree, signal);
  if (status.code !== 0) return { error: `git status failed:\n${status.stderr.trim()}` };
  const changedPaths = parseStatusZ(status.stdout);
  if (changedPaths.length > 0) {
    return { error: "Worktree is dirty — forge requires a clean worktree before starting." };
  }
  const diffStat = await git(["diff", "--stat", "HEAD"], worktree, signal);
  const diff = await git(["diff", "HEAD"], worktree, signal);
  const capped = cap(diff.stdout, maxBytes);
  return {
    state: {
      headHash: head.stdout.trim(),
      changedPaths,
      statusPorcelain: status.stdout,
      diffStat: diffStat.stdout,
      diff: capped.text,
      diffTruncated: capped.truncated,
    },
  };
}

/**
 * Capture evidence of the changes a worker attempt produced. Every command
 * here feeds attribution, protected-path vet, or judge evidence — so any
 * nonzero exit fails closed with the exact failing command and stderr.
 */
export async function captureAttemptEvidence(
  worktree: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ state?: AttemptEvidence; error?: string }> {
  const head = await git(["rev-parse", "HEAD"], worktree, signal);
  if (head.code !== 0) return { error: `git rev-parse HEAD failed:\n${head.stderr.trim()}` };
  const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], worktree, signal);
  if (status.code !== 0) return { error: `git status failed:\n${status.stderr.trim()}` };
  const diff = await git(["diff", "HEAD"], worktree, signal);
  if (diff.code !== 0) return { error: `git diff HEAD failed:\n${diff.stderr.trim()}` };
  const capped = cap(diff.stdout, maxBytes);
  return {
    state: {
      headHash: head.stdout.trim(),
      changedPaths: parseStatusZ(status.stdout),
      statusPorcelain: status.stdout,
      diff: capped.text,
      diffTruncated: capped.truncated,
    },
  };
}

export type AttemptEvidence = {
  headHash: string;
  changedPaths: string[];
  statusPorcelain: string;
  diff: string;
  diffTruncated: boolean;
};
