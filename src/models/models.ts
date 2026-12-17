import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { ChatOpenRouter } from "@langchain/openrouter";

import { loadProfileRuntime } from "../composition.js";

/**
 * Legacy named exports for the current static graph. Models are now resolved
 * through the registry and composition root (env-configured default profile or
 * AGENT_MODEL_PROFILE) instead of constructing standalone ChatOpenRouter
 * singletons here. Stage B replaces these exports with per-invocation runtime
 * resolution.
 */
const runtime = loadProfileRuntime(process.env);

/** Chat model used by the agent graphs. Override with AGENT_MODEL. */
export const model = runtime.createChatModel("agent") as ChatOpenRouter;

/** Model used for structured output. Override with STRUCTURED_MODEL. */
export const structured_model = runtime.createChatModel(
  "structured",
) as ChatOpenRouter;

/**
 * Vision model used by the fetch_image tool. VISION_MODEL is required
 * configuration and is validated lazily so graphs can still start when the
 * tool is registered but never called.
 */
export function getVisionModel(): BaseChatModel {
  return runtime.createVisionModelFactory()();
}
