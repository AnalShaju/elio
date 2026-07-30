import { createOpenRouterProvider } from "./openRouterProvider.js";

/**
 * Resolve the active LLMProvider.
 * Today: OpenRouter (DeepSeek V4 Pro by default).
 * Later: switch on LLM_PROVIDER=openrouter|anthropic|openai|google|…
 */
let cached = null;

export function getLLMProvider() {
  if (cached) return cached;

  const which = String(process.env.LLM_PROVIDER || "openrouter")
    .trim()
    .toLowerCase();

  switch (which) {
    case "openrouter":
    default:
      cached = createOpenRouterProvider();
      break;
  }

  return cached;
}

/** @internal test helper */
export function _resetLLMProviderForTests() {
  cached = null;
}

export { createOpenRouterProvider } from "./openRouterProvider.js";
