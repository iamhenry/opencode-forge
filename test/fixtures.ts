import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { realpath } from "node:fs/promises";

export type Fixture = { worktree: string; cleanup(): Promise<void> };

/** Create a temp clean Git repo with one committed file. Paths are realpath'd (macOS /var symlink). */
export async function createGitRepo(): Promise<Fixture> {
  const raw = await mkdtemp(`${tmpdir()}/forge-test-`);
  const worktree = await realpath(raw);
  const run = (args: string[]) => {
    const p = Bun.spawnSync(["git", ...args], { cwd: worktree, stdout: "pipe", stderr: "pipe" });
    if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${p.stderr.toString()}`);
  };
  run(["init", "-q"]);
  run(["config", "user.email", "forge@test"]);
  run(["config", "user.name", "forge-test"]);
  run(["config", "commit.gpgsign", "false"]);
  await writeFile(`${worktree}/README.md`, "base\n");
  run(["add", "."]);
  run(["commit", "-qm", "init"]);
  return {
    worktree,
    async cleanup() {
      await rm(raw, { recursive: true, force: true });
    },
  };
}
