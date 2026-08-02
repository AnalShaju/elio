import { loadConversationContext } from "./context.js";
import {
  getCurrentCity,
  getGithubContext,
  getGmailContext,
} from "./session.js";
import { retrieveRelevantMemories } from "./memoryManager.js";
import { describeActiveTask, getActiveTask } from "./taskManager.js";
import { getUserTimezone } from "../services/supabase.js";
import { hasActiveCalendarConnection } from "../integrations/calendarConnect.js";
import { hasActiveDocsConnection } from "../integrations/docsConnect.js";
import { hasActiveDriveConnection } from "../integrations/driveConnect.js";
import { hasActiveGithubConnection } from "../integrations/githubConnect.js";
import { hasActiveGmailConnection } from "../integrations/gmailConnect.js";
import { hasActiveTasksConnection } from "../integrations/tasksConnect.js";

const EMPTY_INTEGRATIONS = Object.freeze({
  calendar: false,
  tasks: false,
  docs: false,
  drive: false,
  github: false,
  gmail: false,
});

export function isValidIanaTimezone(tz) {
  if (!tz || typeof tz !== "string") return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Sole timezone resolution for prompt context.
 */
export async function resolveTimezone(chatId) {
  if (chatId) {
    try {
      const tz = await getUserTimezone(chatId);
      if (isValidIanaTimezone(tz)) return tz;
    } catch (err) {
      console.error("ContextBuilder timezone lookup failed:", err.message);
    }
  }
  const fallback = process.env.DEFAULT_TIMEZONE || "Asia/Kolkata";
  return isValidIanaTimezone(fallback) ? fallback : "Asia/Kolkata";
}

function todayLabel(timezone = "Asia/Kolkata") {
  const tz = isValidIanaTimezone(timezone) ? timezone : "Asia/Kolkata";
  return new Date().toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: tz,
  });
}

function nowTimeLabel(timezone = "Asia/Kolkata") {
  const tz = isValidIanaTimezone(timezone) ? timezone : "Asia/Kolkata";
  return new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: tz,
  });
}

async function resolveConnectedIntegrations(composioUserId) {
  if (!composioUserId) return { ...EMPTY_INTEGRATIONS };

  const checks = await Promise.allSettled([
    hasActiveCalendarConnection(composioUserId),
    hasActiveTasksConnection(composioUserId),
    hasActiveDocsConnection(composioUserId),
    hasActiveDriveConnection(composioUserId),
    hasActiveGithubConnection(composioUserId),
    hasActiveGmailConnection(composioUserId),
  ]);

  const ok = (i) =>
    checks[i].status === "fulfilled" && checks[i].value === true;

  return {
    calendar: ok(0),
    tasks: ok(1),
    docs: ok(2),
    drive: ok(3),
    github: ok(4),
    gmail: ok(5),
  };
}

/**
 * ONE place that builds prompt context fields into a system string.
 * Replaces llm.appendContextToSystem.
 */
export function buildSystemPrompt(basePrompt, context = {}) {
  const fields = contextToPromptFields(context);
  let content = String(basePrompt || "");

  const tz = isValidIanaTimezone(fields.timezone)
    ? fields.timezone
    : "Asia/Kolkata";
  const today = todayLabel(tz);
  const nowTime = nowTimeLabel(tz);

  content += `\n\nCURRENT DATE (source of truth — timezone ${tz}): ${today}.
CURRENT TIME (source of truth — timezone ${tz}): ${nowTime}.
When the user asks for today / current date / tomorrow / what day / current time / what time is it, answer ONLY from these lines. Ignore any other date or time in chat history, memory, or summary. "Tomorrow" = the next calendar day after ${today}. Do not invent, round, or shift the clock — use the exact time above.`;

  if (fields.userName) {
    content += `\n\nThe user's name is ${fields.userName}. You know it — never ask again, never say you don't know it. But do NOT sprinkle it into replies. Real friends almost never say each other's name in casual texting. Use it only when it genuinely lands: a warm greeting after a long gap, a moment of real care or concern, or gentle emphasis on something serious. Default: no name at all. If you catch yourself opening or ending a bubble with their name for no reason, drop it.`;
  }

  if (fields.currentCity) {
    content += `\n\nThe user's current city (just confirmed in THIS conversation) is ${fields.currentCity}. When they say "here", "my city", "my area", or "this weekend" without another location, they mean ${fields.currentCity}. Always prefer this over any city that appears in stored memories or older messages.`;
  }

  if (fields.conversationSummary) {
    content += `\n\nEarlier conversation (compressed summary — not the latest messages):\n${fields.conversationSummary}`;
  }

  const memories = fields.memories || [];
  if (memories.length > 0) {
    const memoryList = memories.map((item) => `- ${item}`).join("\n");
    content += `\n\nThings you remember about this user:\n${memoryList}`;
  }

  const integrations =
    context.connectedIntegrations || context.integrations || null;
  if (integrations && typeof integrations === "object") {
    const linked = Object.entries(integrations)
      .filter(([, v]) => v)
      .map(([k]) => k);
    if (linked.length > 0) {
      content += `\n\nConnected integrations for this user: ${linked.join(", ")}.`;
    }
  }

  const taskSummary = context.activeTaskSummary;
  if (taskSummary?.goal) {
    const pending = (taskSummary.pending || []).join(", ") || "none";
    const completed = (taskSummary.completed || []).join(", ") || "none";
    content += `\n\nActive multi-step task: "${taskSummary.goal}". Completed steps: ${completed}. Pending steps: ${pending}.`;
  }

  const gh = context.githubContext;
  if (gh && (gh.owner || gh.repo || gh.runId != null)) {
    const parts = [];
    if (gh.owner && gh.repo) parts.push(`default repo ${gh.owner}/${gh.repo}`);
    else if (gh.owner) parts.push(`default owner ${gh.owner}`);
    if (gh.runId != null) parts.push(`last workflow run_id ${gh.runId}`);
    content += `\n\nGitHub session context (use for follow-ups like "rerun it" / "why did ci fail" unless the user names another repo): ${parts.join("; ")}.`;
  }

  const gm = context.gmailContext;
  if (gm && (gm.messageId || gm.threadId || gm.subject)) {
    const parts = [];
    if (gm.subject) parts.push(`last subject "${gm.subject}"`);
    if (gm.threadId) parts.push(`thread_id ${gm.threadId}`);
    if (gm.messageId) parts.push(`message_id ${gm.messageId}`);
    content += `\n\nGmail session context (use for "reply to that" / "forward this" / "archive it"): ${parts.join("; ")}.`;
  }

  return content;
}

/**
 * @param {object} opts
 * @param {string|number} opts.chatId
 * @param {string} opts.query
 * @param {string|null} [opts.userName]
 * @param {string|number|null} [opts.composioUserId]
 * @param {{ summary?: string|null, recentMessages?: array }|null} [opts.conversation]
 * @param {boolean} [opts.includeIntegrations=true]
 */
export async function buildContext({
  chatId,
  query,
  userName = null,
  composioUserId = null,
  conversation = null,
  includeIntegrations = true,
} = {}) {
  const id = chatId != null ? String(chatId) : null;
  if (!id) {
    throw new Error("buildContext requires chatId");
  }

  const [conversationState, timezone, memories, integrations] =
    await Promise.all([
      conversation
        ? Promise.resolve({
            summary: conversation.summary ?? null,
            recentMessages: conversation.recentMessages ?? [],
          })
        : loadConversationContext(id),
      resolveTimezone(id),
      retrieveRelevantMemories(id, query || "", { userName }),
      includeIntegrations && composioUserId
        ? resolveConnectedIntegrations(composioUserId)
        : Promise.resolve({ ...EMPTY_INTEGRATIONS }),
    ]);

  const currentCity = getCurrentCity(id);
  const activeTask = composioUserId ? getActiveTask(composioUserId) : null;
  const githubContext = composioUserId
    ? getGithubContext(composioUserId)
    : getGithubContext(id);
  const gmailContext = composioUserId
    ? getGmailContext(composioUserId)
    : getGmailContext(id);

  return {
    recentConversation: conversationState.recentMessages || [],
    recentMessages: conversationState.recentMessages || [],
    conversationSummary: conversationState.summary ?? null,
    relevantMemory: memories,
    memories,
    userProfile: {
      userName: userName || null,
      currentCity: currentCity || null,
    },
    userName: userName || null,
    currentCity: currentCity || null,
    timezone,
    connectedIntegrations: integrations,
    integrations,
    activeTask,
    activeTaskSummary: composioUserId
      ? describeActiveTask(composioUserId)
      : null,
    githubContext,
    gmailContext,
  };
}

export function contextToPromptFields(context) {
  if (!context) {
    return {
      memories: [],
      conversationSummary: null,
      userName: null,
      currentCity: null,
      timezone: null,
    };
  }
  return {
    memories: context.memories || context.relevantMemory || [],
    conversationSummary: context.conversationSummary ?? null,
    userName: context.userName ?? context.userProfile?.userName ?? null,
    currentCity: context.currentCity ?? context.userProfile?.currentCity ?? null,
    timezone: context.timezone ?? null,
  };
}
