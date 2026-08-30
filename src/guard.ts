/**
 * Session guard registry. Forge creates child sessions via the native SDK and
 * enforces tool policy plugin-side via `tool.execute.before`:
 *  - worker sessions: bash / task / agent tools denied; edits to protected paths denied
 *  - judge sessions: ALL tools denied (judge gets only the payload text)
 */

import { createProtectedMatcher, type ProtectedMatcher } from "./protected.ts";

export type SessionRole = "worker" | "judge";

const WORKER_DENIED_TOOLS = new Set(["bash", "task", "agent", "subagent", "question", "council", "forge"]);
// Tool names whose args may carry a file path to create/modify/delete.
const MUTATING_TOOLS = new Set(["edit", "write", "patch", "multiedit", "apply_patch", "create", "movefile", "removefile"]);

function extractPath(args: any): string | undefined {
  return args?.filePath ?? args?.file_path ?? args?.path ?? args?.target;
}

export class SessionGuard {
  private roles = new Map<string, SessionRole>();
  private matchers = new Map<string, ProtectedMatcher>();

  register(sessionID: string, role: SessionRole, dontTouch: string[], extraProtected: string[]): void {
    this.roles.set(sessionID, role);
    this.matchers.set(sessionID, createProtectedMatcher(dontTouch, extraProtected));
  }

  forget(sessionID: string): void {
    this.roles.delete(sessionID);
    this.matchers.delete(sessionID);
  }

  role(sessionID: string): SessionRole | undefined {
    return this.roles.get(sessionID);
  }

  /** Returns a denial reason if the tool call must be blocked, else undefined. */
  check(sessionID: string, toolName: string, args: any): string | undefined {
    const role = this.roles.get(sessionID);
    if (!role) return undefined;
    const tool = toolName.toLowerCase();
    if (role === "judge") {
      return "forge judge sessions have no tools and no repo access.";
    }
    if (WORKER_DENIED_TOOLS.has(tool)) {
      return `forge worker sessions cannot use "${tool}" — workers inspect and edit via native read/edit tools only.`;
    }
    if (MUTATING_TOOLS.has(tool)) {
      const p = extractPath(args);
      if (p === undefined) return undefined;
      const matcher = this.matchers.get(sessionID)!;
      if (matcher.matches(p)) {
        return `PROTECTED PATH: "${p}" is protected (dont_touch / forge defaults). Modifying it is a terminal hard violation.`;
      }
    }
    return undefined;
  }
}
