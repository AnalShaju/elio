/**
 * LLMProvider — single abstraction for chat completions.
 *
 * Call sites (llm.js) must only use this interface. Provider-specific
 * details (OpenRouter URLs, API keys, cache_control, reasoning.effort, …)
 * stay inside the implementation.
 *
 * Future: Claude / GPT / Gemini / Qwen providers implement the same shape.
 *
 * @typedef {object} LLMMessage
 * @property {string} role
 * @property {string|array|null} [content]
 * @property {array} [tool_calls]
 * @property {string} [tool_call_id]
 * @property {string} [reasoning_content]
 * @property {string} [name]
 *
 * @typedef {object} LLMChatRequest
 * @property {LLMMessage[]} messages
 * @property {number} [maxTokens]
 * @property {number} [temperature]
 * @property {number} [timeoutMs]
 * @property {boolean} [jsonMode]
 * @property {array|null} [tools] - OpenAI-style tool definitions
 * @property {string|object} [toolChoice] - "auto" | "none" | "required" | …
 *
 * @typedef {object} LLMUsage
 * @property {number} [promptTokens]
 * @property {number} [completionTokens]
 * @property {number} [cacheReadTokens]
 * @property {number} [cacheWriteTokens]
 *
 * @typedef {object} LLMChatResponse
 * @property {string} content
 * @property {string|null} reasoningContent
 * @property {array} toolCalls
 * @property {string|null} finishReason
 * @property {LLMUsage} [usage]
 *
 * @typedef {object} LLMProvider
 * @property {string} name - e.g. "openrouter"
 * @property {string} [model]
 * @property {number} defaultTimeoutMs
 * @property {() => boolean} isConfigured
 * @property {(request: LLMChatRequest) => Promise<LLMChatResponse>} chat
 */

export {};
