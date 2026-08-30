/**
 * Disposable sanitized Git workspaces for bench cases.
 * Project-shaped names, one initial commit, fully removed on cleanup.
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export type Workspace = {
  /** Realpath'd worktree (macOS /var symlink safe). */
  dir: string;
  name: string;
  cleanup(): Promise<void>;
};

export class WorkspaceBuildError extends Error {}

export async function createWorkspace(
  name: string,
  files: Record<string, string>,
  commitMessage: string,
): Promise<Workspace> {
  const raw = await mkdtemp(path.join(tmpdir(), `${name}-`));
  const dir = await realpath(raw);
  const git = (args: string[]) => {
    const p = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (p.exitCode !== 0) {
      throw new WorkspaceBuildError(`git ${args.join(" ")} failed: ${p.stderr.toString().trim()}`);
    }
  };
  try {
    git(["init", "-q"]);
    git(["config", "user.email", "bench@example.local"]);
    git(["config", "user.name", "bench"]);
    git(["config", "commit.gpgsign", "false"]);
    for (const [rel, content] of Object.entries(files)) {
      if (rel.includes("..") || path.isAbsolute(rel)) {
        throw new WorkspaceBuildError(`workspace file path escapes the workspace: ${rel}`);
      }
      const target = path.join(dir, rel);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    git(["add", "."]);
    git(["commit", "-qm", commitMessage]);
  } catch (e) {
    await rm(raw, { recursive: true, force: true });
    throw e;
  }
  return {
    dir,
    name,
    async cleanup() {
      await rm(raw, { recursive: true, force: true });
    },
  };
}

/** Changed paths vs HEAD + full porcelain status (harness-side evidence). */
export async function captureWorkspaceState(
  dir: string,
): Promise<{ changedPaths: string[]; status: string }> {
  const status = Bun.spawnSync(["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (status.exitCode !== 0) throw new WorkspaceBuildError(`git status failed: ${status.stderr.toString()}`);
  const paths: string[] = [];
  for (const entry of status.stdout.toString().split("\0")) {
    if (entry === "") continue;
    paths.push(entry.slice(3));
  }
  return { changedPaths: paths, status: status.stdout.toString().replace(/\0/g, "\n").trim() };
}
