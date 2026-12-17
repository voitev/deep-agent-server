import type { ModelProviderAdapter } from "../models/provider.js";
import type { ModelProvider } from "../models/registry.js";
import { openRouterProvider } from "./openrouter.js";

const PROVIDERS: Record<ModelProvider, ModelProviderAdapter> = {
  openrouter: openRouterProvider,
};

export function getProviderAdapter(
  provider: ModelProvider,
): ModelProviderAdapter {
  return PROVIDERS[provider];
}

export type { ModelProviderAdapter };
