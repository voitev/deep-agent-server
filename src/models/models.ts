import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { ChatOpenRouter } from "@langchain/openrouter";

import { loadProfileRuntime } from "../composition.js";

/**
 * Legacy named exports kept for backward compatibility and tests. The graph
 * no longer uses these singletons: middleware and tools resolve the model per
 * invocation through the registry and composition root using the persisted
 * thread profileId.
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
