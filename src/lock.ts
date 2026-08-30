/**
 * Exclusive per-worktree forge lock, stored inside the Git dir
 * (`<git-dir>/forge.lock`) so it never shows up in `git status`.
 * Exclusive create (O_EXCL). Stale locks (dead pid) are stolen.
 * Fail closed: the pipeline re-verifies ownership (token match) before each
 * stage and treats lock loss as a terminal error.
 */

import { git } from "./git.ts";

export type ForgeLock = {
  /** Verify the lock file still exists and still holds our token. Throws on loss. */
  assertOwned(): Promise<void>;
  release(): Promise<void>;
};

type LockBody = { pid: number; token: string; acquiredAt: string };

async function gitDir(worktree: string): Promise<string> {
  const run = await git(["rev-parse", "--absolute-git-dir"], worktree);
  if (run.code !== 0) throw new Error(`cannot resolve git dir: ${run.stderr.trim()}`);
  return run.stdout.trim();
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function acquireForgeLock(worktree: string): Promise<ForgeLock> {
  const dir = await gitDir(worktree);
  const path = `${dir}/forge.lock`;
  const token = crypto.randomUUID();
  const body: LockBody = { pid: process.pid, token, acquiredAt: new Date().toISOString() };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await import("node:fs").then((fs) =>
        fs.promises.open(path, "wx", 0o600),
      );
      await fh.writeFile(JSON.stringify(body, null, 2));
      await fh.close();
      return ownedLock(path, token);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw e;
      // Existing lock: steal only if the recorded pid is dead.
      const existing = await Bun.file(path).json().catch(() => null);
      const pid = (existing as LockBody | null)?.pid;
      if (pid === undefined || pidAlive(pid)) {
        throw new Error(
          `Another forge run holds the lock for this worktree (${path}). ` +
            `If you are sure no forge run is active, remove the lock file and retry.`,
        );
      }
      // ponytail: steal-once for dead pids; a live-but-hung pid still blocks (fail closed).
      await import("node:fs").then((fs) => fs.promises.rm(path));
    }
  }
  throw new Error("Could not acquire forge lock (raced twice) — failing closed.");
}

function ownedLock(path: string, token: string): ForgeLock {
  return {
    async assertOwned(): Promise<void> {
      const current = await Bun.file(path)
        .json()
        .catch(() => null)
        .then((v) => (v as LockBody | null)?.token);
      if (current !== token) {
        throw new Error(`Forge lock lost or overwritten at ${path} — failing closed (attribution cannot be guaranteed).`);
      }
    },
    async release(): Promise<void> {
      try {
        const current = await Bun.file(path)
          .json()
          .catch(() => null)
          .then((v) => (v as LockBody | null)?.token);
        if (current === token) await import("node:fs").then((fs) => fs.promises.rm(path));
      } catch {
        // best-effort release; a stuck lock with our dead pid is stealable next time
      }
    },
  };
}
