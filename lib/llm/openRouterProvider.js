/**
 * OpenRouter LLMProvider implementation.
 * Only this file may know about OpenRouter URLs, keys, and request quirks.
 */

import dotenv from "dotenv";

dotenv.config();

const API_URL = "https://openrouter.ai/api/v1/chat/completions";
const DEFAULT_MODEL = "deepseek/deepseek-v4-flash";
const DEFAULT_TIMEOUT_MS = 45000;

function getApiKey() {
  return process.env.OPENROUTER_API_KEY || null;
}

function getModel() {
  return (process.env.OPENROUTER_MODEL || DEFAULT_MODEL).trim();
}

function getDefaultTimeoutMs() {
  return Number(process.env.OPENROUTER_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
}

/** OpenRouter prompt caching — ephemeral cache_control on system messages. */
function withCachedSystemMessages(messages) {
  return (messages || []).map((msg) => {
    if (msg.role !== "system" || Array.isArray(msg.content)) return msg;

    return {
      role: "system",
      content: [
        {
          type: "text",
          text: String(msg.content ?? ""),
          cache_control: { type: "ephemeral" },
        },
      ],
    };
  });
}

/**
 * @returns {import("./LLMProvider.js").LLMProvider}
 */
export function createOpenRouterProvider() {
  const model = getModel();
  const isDeepSeek = /deepseek/i.test(model);
  const defaultTimeoutMs = getDefaultTimeoutMs();

  return {
    name: "openrouter",
    model,
    defaultTimeoutMs,

    isConfigured() {
      return Boolean(getApiKey());
    },

    /**
     * @param {import("./LLMProvider.js").LLMChatRequest} request
     * @returns {Promise<import("./LLMProvider.js").LLMChatResponse>}
     */
    async chat(request = {}) {
      const apiKey = getApiKey();
      if (!apiKey) {
        throw new Error("OPENROUTER_API_KEY is missing in .env");
      }

      const {
        messages = [],
        maxTokens = 150,
        temperature = 0.7,
        timeoutMs = defaultTimeoutMs,
        jsonMode = false,
        tools = null,
        toolChoice = "auto",
      } = request;

      const payload = {
        model,
        messages: withCachedSystemMessages(messages),
        temperature,
        max_tokens: maxTokens,
      };

      if (jsonMode) {
        payload.response_format = { type: "json_object" };
      }

      if (tools?.length) {
        payload.tools = tools;
        payload.tool_choice = toolChoice;
      }

      // Keep Telegram snappy: disable DeepSeek thinking unless explicitly enabled.
      // Tool loops still round-trip reasoning_content if the provider returns it.
      if (isDeepSeek) {
        const effort = (process.env.OPENROUTER_REASONING_EFFORT || "none").trim();
        payload.reasoning = { effort };
      }

      const body = JSON.stringify(payload);
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      };

      for (let attempt = 1; attempt <= 3; attempt++) {
        let response;

        try {
          response = await fetch(API_URL, {
            method: "POST",
            headers,
            body,
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (err) {
          if (err.name === "TimeoutError") {
            throw new Error("LLM API timed out — try again");
          }
          throw new Error(`LLM API unreachable (${err.message})`);
        }

        if (response.ok) {
          const data = await response.json();
          const message = data.choices?.[0]?.message;
          const usageRaw = data.usage || {};
          const cacheRead =
            usageRaw.cache_read_input_tokens ??
            usageRaw.prompt_tokens_details?.cached_tokens ??
            0;
          const cacheWrite = usageRaw.cache_creation_input_tokens ?? 0;

          const reasoningContent =
            message?.reasoning_content ||
            (typeof message?.reasoning === "string"
              ? message.reasoning
              : null) ||
            null;

          return {
            content: message?.content || "",
            reasoningContent,
            toolCalls: message?.tool_calls || [],
            finishReason: data.choices?.[0]?.finish_reason || null,
            usage: {
              promptTokens: usageRaw.prompt_tokens ?? null,
              completionTokens: usageRaw.completion_tokens ?? null,
              cacheReadTokens: cacheRead,
              cacheWriteTokens: cacheWrite,
            },
          };
        }

        const error = await response.text();

        if (response.status === 429 && attempt < 3) {
          let waitMs = 2000;
          try {
            const err = JSON.parse(error);
            const secs = err?.error?.metadata?.retry_after_seconds;
            if (secs) waitMs = Math.ceil(secs * 1000) + 500;
          } catch {
            // use default wait
          }
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          continue;
        }

        throw new Error(`LLM API error ${response.status}: ${error}`);
      }

      throw new Error("LLM API failed after retries");
    },
  };
}
