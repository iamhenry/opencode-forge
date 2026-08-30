/**
 * opencode-forge — programmatic embedding entry ("opencode-forge/server").
 *
 * Bun-loadable TypeScript source (no dist/build step). For hosts that embed
 * OpenCode or the forge pipeline programmatically; the plugin entry itself
 * lives at the package root ("opencode-forge" -> src/index.ts).
 *
 * Default export is a V1 PluginModule ({ id, server }) so OpenCode 1.18.23's
 * readV1Plugin matches on it and SKIPS the legacy loader's export iteration
 * (which rejects the non-function helper re-exports below). Verified against
 * stable OpenCode 1.18.23.
 */

import { Forge } from "./index.ts";

const pluginModule = { id: "opencode-forge", server: Forge };

export default pluginModule;
export { Forge };
export { runPipeline, type PipelineDeps, type PipelineEvent, type PipelineInput } from "./pipeline.ts";
export { SdkSessionRunner, WORKER_TOOLS_OFF, type SessionRunner } from "./sdk.ts";
export { SessionGuard } from "./guard.ts";
export { acquireForgeLock, type ForgeLock } from "./lock.ts";
export {
  DEFAULT_CONFIG,
  resolveForgeConfig,
  validateContract,
  forgeArgShape,
  parseModelRef,
  TerminalError,
  type ForgeContract,
  type ForgeConfig,
  type ForgeResult,
  type ForgeStatus,
  type SuccessCriterion,
  type AdditionalCheck,
  type ModelRef,
} from "./types.ts";
