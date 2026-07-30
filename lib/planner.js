/**
 * Planner — reasoning + tool decisions only.
 * Executes tools exclusively via ToolExecutor. Never calls getChatReplyWith*.
 */

import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { composio } from "./composio.js";
import { buildSystemPrompt } from "./contextBuilder.js";
import { NeedsConnectError } from "./errors.js";
import { getLLMProvider } from "./llm/index.js";
import {
  completeTask,
  isTaskManagerEnabled,
  markStepCompleted,
  markStepFailed,
  markStepRunning,
  syncPlannerSteps,
} from "./taskManager.js";
import {
  CALENDAR_TOOL_SLUGS,
  DOCS_TOOL_SLUGS,
  DRIVE_TOOL_SLUGS,
  GITHUB_TOOL_SLUGS,
  TASK_TOOL_SLUGS,
  defaultToolRegistry,
  toolExecutor,
} from "./tools/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT = readFileSync(
  join(__dirname, "../brain/brain.md"),
  "utf-8",
).trim();

const PLAIN_TEXT_SUFFIX = `

CRITICAL OUTPUT FORMAT — HARD RULE:
Output ONLY the plain message text the user should read on Telegram. Never JSON. Never a code fence. Never keys like "type", "action", "reply". Never wrap in braces { }. If your first character would be "{", stop and start over with the actual message. Use "|" only to split bubbles when the parts say different things — never send two bubbles that repeat the same confirmation. Nothing else about the reply's structure — just the words.`;

const TOOLS_TTL_MS = 30 * 60 * 1000;
let openaiToolsCache = { fetchedAt: 0, tools: [] };

function clampInt(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), max);
}

export function getPlannerMaxToolCalls() {
  return clampInt(process.env.PLANNER_MAX_TOOL_CALLS, 6, 12);
}

export function getPlannerMaxRounds() {
  return clampInt(process.env.PLANNER_MAX_ROUNDS, 4, 8);
}

function integrationForTool(name) {
  const n = String(name || "");
  if (n.startsWith("GOOGLECALENDAR_")) return "calendar";
  if (n.startsWith("GOOGLETASKS_")) return "tasks";
  if (n.startsWith("GOOGLEDOCS_")) return "docs";
  if (n.startsWith("GOOGLEDRIVE_")) {
    return n.includes("TRASH") ? "drive" : "drive";
  }
  if (n.startsWith("GITHUB_")) return "github";
  return null;
}

function needsConnectType(integration) {
  if (integration === "drive") return "gdrive_needs_connect";
  return `${integration}_needs_connect`;
}

function toolkitSlugForIntegration(integration) {
  return {
    calendar: "googlecalendar",
    tasks: "googletasks",
    docs: "googledocs",
    drive: "googledrive",
    github: "github",
  }[integration];
}

async function resolveConnectedAccountId(userId, integration) {
  if (!composio || !userId || !integration) return null;
  const toolkit = toolkitSlugForIntegration(integration);
  if (!toolkit) return null;
  try {
    const accounts = await composio.connectedAccounts.list({
      userIds: [String(userId)],
      toolkitSlugs: [toolkit],
      statuses: ["ACTIVE"],
    });
    return accounts?.items?.[0]?.id || null;
  } catch (err) {
    console.error("Planner connected-account resolve failed:", err.message);
    return null;
  }
}

function toOpenAITool(tool) {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description || tool.name,
      parameters: tool.inputSchema || { type: "object", properties: {} },
    },
  };
}

function parseToolArguments(toolCall) {
  const raw = toolCall?.function?.arguments;
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function toolFingerprint(toolCall) {
  const name = String(toolCall?.function?.name || "");
  const args = parseToolArguments(toolCall);
  return `${name}:${JSON.stringify(args)}`;
}

function sanitizeHistory(history = []) {
  return (history || [])
    .map((msg) => {
      const content = String(msg.content || "").trim();
      if (!content) return null;
      if (msg.role === "assistant" && content.startsWith("{") && /"type"\s*:/.test(content)) {
        return null;
      }
      return { role: msg.role, content };
    })
    .filter(Boolean);
}

function assistantToolTurnMessage(response, toolCalls) {
  const msg = {
    role: "assistant",
    content: response.content || null,
    tool_calls: toolCalls,
  };
  if (response.reasoningContent) {
    msg.reasoning_content = response.reasoningContent;
  }
  return msg;
}

function isUsableReply(reply) {
  if (typeof reply !== "string") return false;
  const t = reply.trim();
  return t.length >= 1 && t !== "{}";
}

/**
 * Build OpenAI tool defs: web_search + all Composio slugs (schemas hydrated).
 */
async function loadOpenAITools(composioUserId) {
  const web = defaultToolRegistry.get("web_search");
  const local = web ? [toOpenAITool(web)] : [];

  if (
    openaiToolsCache.tools.length > 0 &&
    Date.now() - openaiToolsCache.fetchedAt < TOOLS_TTL_MS
  ) {
    return [...local, ...openaiToolsCache.tools];
  }

  if (!composio || !composioUserId) {
    return local;
  }

  const allSlugs = [
    ...CALENDAR_TOOL_SLUGS,
    ...TASK_TOOL_SLUGS,
    ...DOCS_TOOL_SLUGS,
    ...GITHUB_TOOL_SLUGS,
    ...DRIVE_TOOL_SLUGS,
  ];
  const unique = [...new Set(allSlugs)];

  try {
    const fetched = await composio.tools.get(String(composioUserId), {
      tools: unique,
    });
    const tools = Array.isArray(fetched) ? fetched : [];
    defaultToolRegistry.hydrateFromOpenAITools(tools);
    openaiToolsCache = { fetchedAt: Date.now(), tools };
    return [...local, ...tools];
  } catch (err) {
    console.error("Planner tools.get failed:", err.message);
    // Fall back to registry stubs so the model can still call by name.
    const stubs = unique
      .map((name) => defaultToolRegistry.get(name))
      .filter(Boolean)
      .map(toOpenAITool);
    return [...local, ...stubs];
  }
}

function buildPlannerSystemPrompt(context) {
  let base = SYSTEM_PROMPT + PLAIN_TEXT_SUFFIX;
  base = buildSystemPrompt(base, context);

  base += `

PLANNER RUNTIME — HARD RULES:
- You have function tools. Call them when the user needs calendar, tasks, docs, drive, github, or live search.
- Reminders / "ping me" / "remind me" → Google Tasks tools (due date), never invent a local reminder.
- Weather / news / scores / prices → web_search with a concrete query (include city when known).
- After tools return, reply in plain Telegram text only (personality above). Never JSON.
- If multiple asks in one message, call multiple tools, then one short combined confirmation.
- Never claim success unless a tool result confirms it.
- There is no email/gmail tool — say so plainly if asked, and still run other tools they asked for.`;

  return base;
}

/**
 * @returns {Promise<{ reply: string } | { needsConnect: object }>}
 */
export async function runPlanner({
  context,
  userMessage,
  history = [],
  composioUserId = null,
  trackingId = null,
} = {}) {
  const llm = getLLMProvider();
  const maxRounds = getPlannerMaxRounds();
  const maxToolCalls = getPlannerMaxToolCalls();
  const integrations = context?.connectedIntegrations || context?.integrations || {};

  const openaiTools = await loadOpenAITools(composioUserId);
  const systemContent = buildPlannerSystemPrompt(context);

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
    { role: "user", content: userMessage },
  ];

  let toolCallCount = 0;
  const seen = new Set();
  const timezone = context?.timezone || null;

  for (let round = 0; round < maxRounds; round++) {
    const budgetLeft = maxToolCalls - toolCallCount;
    const lastRound = round === maxRounds - 1 || budgetLeft <= 0;
    const toolChoice = lastRound ? "none" : "auto";

    const response = await llm.chat({
      messages,
      maxTokens: 800,
      temperature: round === 0 ? 0.4 : 0.3,
      timeoutMs: llm.defaultTimeoutMs,
      jsonMode: false,
      tools: lastRound ? null : openaiTools,
      toolChoice,
    });

    const toolCalls = Array.isArray(response.toolCalls)
      ? response.toolCalls
      : [];

    if (toolCalls.length === 0) {
      const text = String(response.content || "").trim();
      if (isUsableReply(text)) {
        if (isTaskManagerEnabled() && composioUserId) {
          completeTask(composioUserId);
        }
        return { reply: text };
      }
      break;
    }

    const toRun = [];
    for (const tc of toolCalls) {
      if (toRun.length >= budgetLeft) break;
      const fp = toolFingerprint(tc);
      if (seen.has(fp)) continue;
      seen.add(fp);
      toRun.push(tc);
    }

    if (toRun.length === 0) {
      const text = String(response.content || "").trim();
      if (isUsableReply(text)) return { reply: text };
      break;
    }

    if (isTaskManagerEnabled() && composioUserId) {
      syncPlannerSteps(
        composioUserId,
        userMessage,
        toRun.map((tc) => String(tc?.function?.name || "")),
        trackingId,
      );
    }

    messages.push(assistantToolTurnMessage(response, toRun));

    for (const tc of toRun) {
      const name = String(tc?.function?.name || "");
      const args = parseToolArguments(tc);
      const integration = integrationForTool(name);

      if (isTaskManagerEnabled() && composioUserId && name) {
        markStepRunning(composioUserId, name);
      }

      try {
        if (integration && integrations && integrations[integration] === false) {
          // Docs delete uses Drive trash — keep docs-specific OAuth copy/pending.
          const connectType =
            name === "GOOGLEDRIVE_TRASH_FILE"
              ? "drive_needs_connect"
              : needsConnectType(integration);
          throw new NeedsConnectError({
            integration,
            pendingMessage: userMessage,
            type: connectType,
          });
        }

        let connectedAccountId = null;
        if (integration && composioUserId) {
          connectedAccountId = await resolveConnectedAccountId(
            composioUserId,
            integration,
          );
        }

        const data = await toolExecutor.execute(name, args, {
          userId: composioUserId,
          connectedAccountId,
          timezone,
        });

        toolCallCount += 1;

        if (isTaskManagerEnabled() && composioUserId && name) {
          markStepCompleted(composioUserId, name, "ok");
        }

        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(
            data && typeof data === "object" ? data : { result: data },
          ),
        });
      } catch (err) {
        if (err instanceof NeedsConnectError) {
          return { needsConnect: err.toDecision() };
        }

        // Soft-detect Composio "not connected" style failures.
        const msg = String(err?.message || err);
        if (
          integration &&
          /not connected|no connected account|connect/i.test(msg)
        ) {
          return {
            needsConnect: {
              type: needsConnectType(integration),
              pendingMessage: userMessage,
            },
          };
        }

        if (isTaskManagerEnabled() && composioUserId && name) {
          markStepFailed(composioUserId, name, msg);
        }

        toolCallCount += 1;
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ ok: false, error: msg }),
        });
      }
    }

    if (toolCallCount >= maxToolCalls) {
      console.log(`Planner hit max tool calls (${maxToolCalls})`);
    }
  }

  // Last chance: ask model for a plain reply with no tools.
  const final = await llm.chat({
    messages: [
      ...messages,
      {
        role: "user",
        content:
          "Reply to the user now in plain Telegram text only based on the tool results above. No JSON.",
      },
    ],
    maxTokens: 400,
    temperature: 0.4,
    timeoutMs: llm.defaultTimeoutMs,
    jsonMode: false,
  });

  const reply = String(final.content || "").trim();
  if (isUsableReply(reply)) {
    if (isTaskManagerEnabled() && composioUserId) {
      completeTask(composioUserId);
    }
    return { reply };
  }

  return {
    reply: "hey — something glitched on my end. try again?",
  };
}

