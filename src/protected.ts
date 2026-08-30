/**
 * Protected-path matching for dont_touch + built-in defaults.
 *
 * Built-in defaults (always on):
 *  - anything under a `.opencode/` directory or a `.opencode*` file
 *  - `AGENTS.md` variants (case-insensitive, any depth)
 *  - OpenCode config: `opencode.json`, `opencode.jsonc`
 *  - plugin/orchestration files: paths containing a `forge` orchestration marker
 *    (e.g. `forge.config.json`, `*.forge.*`, `opencode-forge/`)
 *
 * dont_touch entries are matched as globs (`*`, `**`, `?`) against
 * worktree-relative POSIX paths, and also as literal path matches.
 */

const BUILTIN_GLOBS = [
  "**/.opencode/**",
  "**/.opencode*",
  "**/AGENTS.md",
  "**/agents.md",
  "**/opencode.json",
  "**/opencode.jsonc",
  "**/forge.config.json",
  "**/forge.config.*.json",
  "**/.forge/**",
  "**/opencode-forge/**",
];

export function globToRegExp(glob: string): RegExp {
  // Conservative protection: "dir/**" also matches the dir itself.
  const suffix = glob.endsWith("/**") ? glob.slice(0, -3) : null;
  const base = suffix ?? glob;
  let re = "";
  for (let i = 0; i < base.length; i++) {
    const c = base[i]!;
    if (c === "*") {
      if (base[i + 1] === "*") {
        re += ".*";
        i++;
        if (base[i + 1] === "/") i++; // `**/` may also match zero segments
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  if (suffix) re += "(?:/.*)?";
  return new RegExp(`^${re}$`, "i");
}

export type ProtectedMatcher = {
  /** True if the worktree-relative POSIX path must never be created/modified/deleted. */
  matches(path: string): boolean;
  /** Human-readable list of active patterns, for evidence. */
  patterns: string[];
};

export function createProtectedMatcher(dontTouch: string[] = [], extra: string[] = []): ProtectedMatcher {
  const patterns = [...BUILTIN_GLOBS, ...extra, ...dontTouch];
  const regexes = patterns.map(globToRegExp);
  return {
    patterns,
    matches(path: string): boolean {
      const p = path.replace(/\\/g, "/").replace(/^\.\//, "");
      if (p === ".git" || p.startsWith(".git/")) return true;
      return regexes.some((re) => re.test(p));
    },
  };
}
