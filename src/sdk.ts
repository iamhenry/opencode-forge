/**
 * Narrow SDK adapter — the ONLY file that talks to @opencode-ai/sdk.
 * Generated SDK types may lag the runtime; all drift is contained here.
 *
 * Sessions are native SDK sessions (no custom agents, no second runtime).
 * `session.prompt` blocks until the assistant finishes and returns the reply.
 */

import type { ModelRef, ForgeContract } from "./types.ts";

export interface SessionRunner {
  /** Create a fresh child session (titled for audit). Returns the session id. */
  create(opts: { title: string; parentID?: string }): Promise<string>;
  /**
   * Send one blocking prompt. `tools` disables named tools for this prompt.
   * Returns the assistant's final text.
   */
  prompt(sessionID: string, text: string, opts: { model?: ModelRef; system?: string; tools?: Record<string, boolean> }): Promise<string>;
  abort(sessionID: string): Promise<void>;
  /**
   * Observe the model a session actually ran on, from stable V1 session data
   * (assistant message providerID/modelID). Null when unknown/unavailable.
   */
  observedModel(sessionID: string): Promise<ModelRef | null>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export class SdkSessionRunner implements SessionRunner {
  constructor(
    private client: any,
    private directory: string,
  ) {}

  private unwrap(res: any, what: string): any {
    if (res?.error) {
      const e = res.error as any;
      const detail = e.body ?? e.payload ?? e.message ?? JSON.stringify(e);
      throw new Error(`forge SDK call failed (${what}): ${String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 500)}`);
    }
    return res?.data;
  }

  async create(opts: { title: string; parentID?: string }): Promise<string> {
    const data = this.unwrap(
      await this.client.session.create({
        body: { title: opts.title, parentID: opts.parentID },
        query: { directory: this.directory },
      }),
      "session.create",
    );
    return data.id;
  }

  async prompt(sessionID: string, text: string, opts: { model?: ModelRef; system?: string; tools?: Record<string, boolean> }): Promise<string> {
    const data = this.unwrap(
      await this.client.session.prompt({
        path: { id: sessionID },
        query: { directory: this.directory },
        body: {
          parts: [{ type: "text", text }],
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.system !== undefined ? { system: opts.system } : {}),
          ...(opts.tools ? { tools: opts.tools } : {}),
        },
      }),
      "session.prompt",
    );
    const parts: any[] = data?.parts ?? [];
    return parts
      .filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
  }

  async abort(sessionID: string): Promise<void> {
    try {
      this.unwrap(await this.client.session.abort({ path: { id: sessionID }, query: { directory: this.directory } }), "session.abort");
    } catch {
      // abort is best-effort during cancellation
    }
  }

  async observedModel(sessionID: string): Promise<ModelRef | null> {
    try {
      const data = this.unwrap(
        await this.client.session.messages({ path: { id: sessionID }, query: { directory: this.directory } }),
        "session.messages",
      );
      const messages: any[] = Array.isArray(data) ? data : [];
      // Live V1 (1.18.x) assistant messages carry role="assistant" with no type
      // field; older SDK generations used type. Accept both, prefer role.
      const assistant = messages
        .map((m) => m?.info)
        .filter((info) => (info?.role === "assistant" || info?.type === "assistant") && info?.providerID && info?.modelID);
      const last = assistant[assistant.length - 1];
      return last ? { providerID: last.providerID, modelID: last.modelID } : null;
    } catch {
      return null; // caller fail-closes when distinctness cannot be proven
    }
  }
}

/** Tools disabled for worker prompts (belt & braces on top of the plugin guard). */
export const WORKER_TOOLS_OFF: Record<string, boolean> = {
  bash: false,
  task: false,
  agent: false,
  subagent: false,
  question: false,
  council: false,
  forge: false,
};
