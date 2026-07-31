/**
 * Planner — reasoning + tool decisions only.
 * Executes tools exclusively via ToolExecutor. Never calls getChatReplyWith*.
 */

import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { composio } from "../integrations/composio.js";
import {
  isAuthFailureMessage,
  listActiveConnectedAccount,
} from "../integrations/connectedAccounts.js";
import { buildSystemPrompt } from "./contextBuilder.js";
import { NeedsConnectError } from "./errors.js";
import {
  looksCalendarRelated,
  looksTasksRelated,
} from "./intentHints.js";
import { getLLMProvider } from "../llm/index.js";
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
} from "../tools/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT = readFileSync(
  join(__dirname, "../../brain/brain.md"),
  "utf-8",
).trim();

const PLAIN_TEXT_SUFFIX = `

CRITICAL OUTPUT FORMAT — HARD RULE:
Output ONLY the plain message text the user should read on Telegram. Never JSON. Never a code fence. Never keys like "type", "action", "reply". Never wrap in braces { }. If your first character would be "{", stop and start over with the actual message. Never use markdown: no **bold**, no *italics*, no # headers, no backticks, no bullet lists. Section labels must be plain words without ** around them. Use "|" only to split bubbles when the parts say different things — never send two bubbles that repeat the same confirmation. Nothing else about the reply's structure — just the words.`;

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
  const account = await listActiveConnectedAccount(userId, integration);
  return account?.id || null;
}

/** Force a tool round for mutations / account questions so the model cannot bluff. */
function shouldForceTools(userMessage, history = []) {
  const t = String(userMessage || "").trim();
  if (!t) return false;
  if (/\b(which|what)\b.{0,60}\b(gmail|e-?mail|account|mail)\b/i.test(t)) {
    return true;
  }
  if (
    looksTasksRelated(t, history) &&
    /\b(add|create|put|remind|delete|remove|complete|finish|list|show|mark|update)\b/i.test(
      t,
    )
  ) {
    return true;
  }
  if (
    looksCalendarRelated(t, history) &&
    /\b(add|create|book|schedule|move|delete|remove|update|cancel|list|show|reschedul)\b/i.test(
      t,
    )
  ) {
    return true;
  }
  return false;
}

function replyClaimsTaskSuccess(text) {
  const t = String(text || "");
  return (
    /\b(added|created|already on (your )?list|put (it|that) on|removed|deleted|completed|marked)\b/i.test(
      t,
    ) &&
    /\b(task|todo|to-?do|assignment|list|reminder)\b/i.test(t)
  );
}

function replyClaimsConnectedEmail(text) {
  return (
    /\b(gmail|e-?mail|@|primary (gmail|mail|account))\b/i.test(String(text || "")) &&
    /\b(connected|linked|account)\b/i.test(String(text || ""))
  );
}

/** True when the model dumped only the address (or address + almost no words). */
function isBareEmailReply(text, email = null) {
  const t = String(text || "").trim();
  if (!t) return false;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)) return true;
  if (!email) return false;
  const e = String(email).trim();
  if (!e) return false;
  if (t.toLowerCase() === e.toLowerCase()) return true;
  if (!t.toLowerCase().includes(e.toLowerCase())) return false;
  const escaped = e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rest = t.replace(new RegExp(escaped, "ig"), "").replace(/[^\p{L}\p{N}]+/gu, "");
  return rest.length < 8;
}

/**
 * Ask the model for a natural line that still includes the exact email.
 * No fixed template sentence — only a rewrite instruction.
 */
async function humanizeAccountEmailReply(llm, { userMessage, email, draft }) {
  const response = await llm.chat({
    messages: [
      {
        role: "system",
        content: `${SYSTEM_PROMPT}${PLAIN_TEXT_SUFFIX}

The user's linked account email is exactly: ${email}
Write one short natural Telegram reply to their question that includes that exact email in the sentence. Stay in character. Never reply with only the bare email. Never invent a different address.`,
      },
      { role: "user", content: String(userMessage || "") },
      ...(draft
        ? [
            { role: "assistant", content: draft },
            {
              role: "user",
              content:
                "Too bare — rewrite as a normal friendly chat line that still includes the email.",
            },
          ]
        : []),
    ],
    maxTokens: 120,
    temperature: 0.75,
    timeoutMs: Math.min(llm.defaultTimeoutMs, 20000),
    jsonMode: false,
  });

  const text = String(response.content || "").trim();
  if (
    isUsableReply(text) &&
    text.toLowerCase().includes(String(email).toLowerCase()) &&
    !isBareEmailReply(text, email)
  ) {
    return text;
  }
  if (
    isUsableReply(text) &&
    text.toLowerCase().includes(String(email).toLowerCase())
  ) {
    return text;
  }
  return null;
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
  const localNames = ["web_search", "get_connected_account_info"];
  const local = localNames
    .map((n) => defaultToolRegistry.get(n))
    .filter(Boolean)
    .map(toOpenAITool);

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
- You have function tools. Call them when the user needs calendar, tasks, docs, drive, github, live search, or which account/Gmail is connected.
- Reminders / "ping me" / "remind me" → Google Tasks tools (due date), never invent a local reminder.
- Adding a task → GOOGLETASKS_INSERT_TASK (tasklist_id="@default" unless you know another list). Set due for "tonight/today/tomorrow". Never say "added" / "already on your list" unless a tool result shows a real task id or list match.
- Which Gmail / which account → call get_connected_account_info (THIS user's account only). If email is present, answer in a short natural Elio line that includes that exact address — never reply with only the bare email. If email is null, say so honestly and suggest they connect their own Google Drive. NEVER invent an address. NEVER claim or guess another person's email.
- If a tool fails with permission / auth / expired token: do NOT invent "tap reconnect" text. Return a short failure note only — the app will send the real Connect button.
- Weather / news / scores / prices → web_search with a concrete query (include city when known).
- After tools return, reply in plain Telegram text only (personality above). Never JSON.
- If multiple asks in one message, call multiple tools, then one short combined confirmation.
- Never claim success unless a tool result confirms it.
- There is no email send/read (Gmail inbox) tool — say so plainly if asked to send mail.
- Voice notes are supported (already transcribed to text before you see them). If asked whether you understand voice: yes. Never say text-only / coming soon / roadmap.`;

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
  const forceTools = shouldForceTools(userMessage, history);
  let sawTaskToolSuccess = false;
  let sawAccountInfoTool = false;
  let lastAccountEmail = null;
  let forcedNudgeUsed = false;

  async function finalizeReply(text) {
    let reply = String(text || "")
      .trim()
      .replace(/\*\*/g, "");
    if (
      sawAccountInfoTool &&
      lastAccountEmail &&
      isBareEmailReply(reply, lastAccountEmail)
    ) {
      try {
        const human = await humanizeAccountEmailReply(llm, {
          userMessage,
          email: lastAccountEmail,
          draft: reply,
        });
        if (human) reply = String(human).replace(/\*\*/g, "");
      } catch (err) {
        console.error("Account email humanize failed:", err.message);
      }
    }
    return reply;
  }

  for (let round = 0; round < maxRounds; round++) {
    const budgetLeft = maxToolCalls - toolCallCount;
    const lastRound = round === maxRounds - 1 || budgetLeft <= 0;
    const requireTools =
      forceTools && !lastRound && toolCallCount === 0 && !forcedNudgeUsed;
    const toolChoice = lastRound ? "none" : requireTools ? "required" : "auto";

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
      // Model tried to confirm a task/account without tools — nudge once.
      if (
        forceTools &&
        !lastRound &&
        !forcedNudgeUsed &&
        toolCallCount === 0 &&
        (replyClaimsTaskSuccess(text) || replyClaimsConnectedEmail(text) || !text)
      ) {
        forcedNudgeUsed = true;
        if (text) {
          messages.push({ role: "assistant", content: text });
        }
        messages.push({
          role: "user",
          content:
            "You did not call tools. Call Google Tasks / get_connected_account_info now before answering. Do not claim a task was added or invent a Gmail address.",
        });
        continue;
      }

      if (
        isUsableReply(text) &&
        !(
          forceTools &&
          toolCallCount === 0 &&
          (replyClaimsTaskSuccess(text) || replyClaimsConnectedEmail(text))
        )
      ) {
        const reply = await finalizeReply(text);
        if (isTaskManagerEnabled() && composioUserId) {
          completeTask(composioUserId);
        }
        return { reply };
      }

      if (
        forceTools &&
        toolCallCount === 0 &&
        replyClaimsTaskSuccess(text)
      ) {
        return {
          reply:
            "couldn't reach google tasks just now — try again in a sec?",
        };
      }
      if (
        forceTools &&
        toolCallCount === 0 &&
        replyClaimsConnectedEmail(text)
      ) {
        return {
          reply:
            "your google tasks is linked, but i can't see which gmail from here — check the google account you used when you tapped Connect in the tasks app.",
        };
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
        if (name.startsWith("GOOGLETASKS_")) sawTaskToolSuccess = true;
        if (name === "get_connected_account_info") {
          sawAccountInfoTool = true;
          if (data && typeof data === "object" && data.email) {
            lastAccountEmail = String(data.email);
          }
        }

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

        // Soft-detect Composio auth / permission failures → real OAuth link.
        const msg = String(err?.message || err);
        if (integration && isAuthFailureMessage(msg)) {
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
  const finalNudge = lastAccountEmail
    ? `Reply to the user now in plain Telegram text based on the tool results. Include the email ${lastAccountEmail} inside a short natural sentence — never send only the bare email. No JSON.`
    : "Reply to the user now in plain Telegram text only based on the tool results above. No JSON.";

  const final = await llm.chat({
    messages: [
      ...messages,
      {
        role: "user",
        content: finalNudge,
      },
    ],
    maxTokens: 400,
    temperature: 0.55,
    timeoutMs: llm.defaultTimeoutMs,
    jsonMode: false,
  });

  let reply = await finalizeReply(String(final.content || "").trim());

  if (
    forceTools &&
    looksTasksRelated(userMessage, history) &&
    replyClaimsTaskSuccess(reply) &&
    !sawTaskToolSuccess
  ) {
    reply =
      "couldn't reach google tasks just now — try again in a sec?";
  }
  if (
    forceTools &&
    replyClaimsConnectedEmail(reply) &&
    !sawAccountInfoTool
  ) {
    reply =
      "your google tasks is linked, but i can't see which gmail from here — check the google account you used when you tapped Connect.";
  }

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

