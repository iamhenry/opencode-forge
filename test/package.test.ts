/**
 * Packaging tests: source-first metadata, GitHub-installable surface, and a
 * safe local install/import smoke (no dist, no network, no project Git state).
 */
import { describe, test, expect, afterEach } from "bun:test";
import pkg from "../package.json";
import { mkdir, cp, rm, writeFile, readdir } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const REPO_URL = "https://github.com/iamhenry/opencode-forge";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function exportPath(key: string, kind: "types" | "import" | "default"): string {
  const entry = (pkg.exports as Record<string, unknown>)[key] as Record<string, string>;
  return path.join(ROOT, entry[kind]!);
}

describe("package metadata (source-first, GitHub-installable)", () => {
  test("exports point at shipped TypeScript source — never generated dist", () => {
    for (const key of [".", "./server"]) {
      for (const kind of ["types", "import", "default"] as const) {
        const p = exportPath(key, kind);
        expect(p.endsWith(".ts")).toBe(true);
        expect(p.includes("/dist/")).toBe(false);
      }
    }
  });

  test("files ships source/README/LICENSE/config — no dist dependency", () => {
    expect(pkg.files).toContain("src");
    expect(pkg.files).toContain("README.md");
    expect(pkg.files).toContain("LICENSE");
    expect(pkg.files).toContain("forge.config.example.json");
    expect(pkg.files).not.toContain("dist");
  });

  test("metadata points at the public repo and MIT license", () => {
    expect(pkg.license).toBe("MIT");
    expect((pkg.repository as { url: string }).url).toBe(`git+${REPO_URL}.git`);
    expect(pkg.homepage).toBe(`${REPO_URL}#readme`);
    expect((pkg.bugs as { url: string }).url).toBe(`${REPO_URL}/issues`);
    expect(Array.isArray(pkg.keywords) && pkg.keywords.length > 0).toBe(true);
  });

  test("shipped files exist on disk", async () => {
    const { stat } = await import("node:fs/promises");
    for (const f of [...pkg.files, "package.json"]) {
      const s = await stat(path.join(ROOT, f)); // throws if missing; works for dirs like src/
      expect(s.isDirectory() || s.isFile()).toBe(true);
    }
  });
});

describe("source entries are Bun-loadable", () => {
  test("root entry exports the Forge plugin (named + default)", async () => {
    const mod = await import(exportPath(".", "default"));
    expect(typeof mod.Forge).toBe("function");
    expect(mod.default).toBe(mod.Forge);
  });

  test("./server entry exposes the programmatic embedding surface", async () => {
    const srv = await import(exportPath("./server", "default"));
    expect(typeof srv.Forge).toBe("function");
    expect(typeof srv.runPipeline).toBe("function");
    expect(typeof srv.SdkSessionRunner).toBe("function");
    expect(typeof srv.SessionGuard).toBe("function");
    expect(typeof srv.acquireForgeLock).toBe("function");
    expect(typeof srv.validateContract).toBe("function");
    expect(srv.DEFAULT_CONFIG.workerModel).toBe("opencode-go/glm-5.3-flash");
  });

  test("./server default is a V1 PluginModule ({ id, server }), matching readV1Plugin", async () => {
    const srv = await import(exportPath("./server", "default"));
    const mod = srv.default as { id?: unknown; server?: unknown };
    expect(typeof mod).toBe("object");
    expect(mod).not.toBeNull();
    expect(mod.id).toBe("opencode-forge");
    expect(typeof mod.server).toBe("function");
    expect(mod.server).toBe(srv.Forge);
  });

  test("V1 detection matches server default and bypasses legacy export iteration; root default stays a function plugin", async () => {
    // Mirrors OpenCode 1.18.23 loader logic: readV1Plugin detects a module as
    // V1 when it is an object with a `server` function, and in that case it
    // never iterates the module's exports (legacy path rejects non-function
    // helper exports like DEFAULT_CONFIG / TerminalError).
    const isV1Module = (m: unknown): boolean =>
      typeof m === "object" && m !== null && typeof (m as { server?: unknown }).server === "function";

    const srv = await import(exportPath("./server", "default"));
    expect(isV1Module(srv.default)).toBe(true); // detected => legacy iteration skipped
    // If the legacy path WERE (incorrectly) run, it would reject these helpers:
    expect(typeof (srv as Record<string, unknown>).DEFAULT_CONFIG).toBe("object");
    expect(typeof (srv as Record<string, unknown>).TerminalError).toBe("function"); // class = function, but runPipeline-less helpers prove the point
    expect(typeof (srv as Record<string, unknown>).forgeArgShape).toBe("object");

    const root = await import(exportPath(".", "default"));
    expect(typeof root.default).toBe("function"); // function plugin form, unchanged
    expect(isV1Module(root.default)).toBe(false);
  });
});

describe("install/import smoke (local Git-working-tree source install, no dist)", () => {
  /**
   * Simulates what OpenCode's Bun installer does with a git-hosted plugin:
   * install the package from a Git working tree (source only) into a clean
   * consumer project, then import the shipped entry. Bun 1.3.5 cannot resolve
   * `git+file:` refs locally (works over https for real GitHub installs), so
   * the transport here is a folder dep of a committed Git repo — the same
   * source, the same no-build import path.
   */
  test("installs from source and imports the plugin without a build step", async () => {
    // Stage the package into a throwaway Git repo (NOT the project dir).
    const repo = await mkdtemp(`${tmpdir()}/forge-pkg-repo-`);
    tempDirs.push(repo);
    await cp(path.join(ROOT, "src"), path.join(repo, "src"), { recursive: true });
    for (const f of ["package.json", "README.md", "LICENSE", "forge.config.example.json", "tsconfig.json"]) {
      await cp(path.join(ROOT, f), path.join(repo, f));
    }
    const git = (args: string[]) => {
      const p = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
      if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
    };
    git(["init", "-q"]);
    git(["config", "user.email", "pkg@test"]);
    git(["config", "user.name", "pkg-test"]);
    git(["add", "."]);
    git(["commit", "-qm", "pkg"]);

    // Clean consumer project installs the staged source package.
    const app = await mkdtemp(`${tmpdir()}/forge-pkg-app-`);
    tempDirs.push(app);
    await writeFile(path.join(app, "package.json"), JSON.stringify({ name: "forge-consumer", version: "0.0.0" }));
    const add = Bun.spawnSync(["bun", "add", repo], { cwd: app, stdout: "pipe", stderr: "pipe" });
    if (add.exitCode !== 0) throw new Error(`bun add failed: ${add.stderr.toString() || add.stdout.toString()}`);

    // Bun symlinks folder deps and resolves imports from the symlink target,
    // so bridge dependency resolution: staged repo sees the consumer's deps
    // (real git/https installs get deps colocated under node_modules instead).
    await Bun.write(path.join(repo, ".bridge"), ""); // ensure dir writable before linking
    await (await import("node:fs/promises")).symlink(path.join(app, "node_modules"), path.join(repo, "node_modules"), "dir");

    const installed = path.join(app, "node_modules", "opencode-forge");
    // Installed package is source-only: src present, dist absent.
    const files = await readdir(installed);
    expect(files).toContain("src");
    expect(files).toContain("LICENSE");
    expect(files).not.toContain("dist");

    // Import both shipped entries exactly as a plugin loader would.
    const root = await import(path.join(installed, "src", "index.ts"));
    expect(typeof root.Forge).toBe("function");
    const server = await import(path.join(installed, "src", "server.ts"));
    expect(typeof server.runPipeline).toBe("function");
  }, 60_000);
});
