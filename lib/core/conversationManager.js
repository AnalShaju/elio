/**
 * ConversationManager — orchestrates one user turn.
 * Telegram adapter (index.js) stays thin; OAuth resume + reply send live here.
 */

import { startChatActionPulse } from "./chatActions.js";
import { track } from "../services/posthog.js";
import {
  getCurrentCity,
  setCurrentCity,
  getPendingCalendarIntent,
  setPendingCalendarIntent,
  clearPendingCalendarIntent,
  getPendingTasksIntent,
  setPendingTasksIntent,
  clearPendingTasksIntent,
  getPendingGithubIntent,
  setPendingGithubIntent,
  clearPendingGithubIntent,
  getPendingGmailIntent,
  setPendingGmailIntent,
  clearPendingGmailIntent,
  getPendingDocsIntent,
  setPendingDocsIntent,
  clearPendingDocsIntent,
  getPendingDriveIntent,
  setPendingDriveIntent,
  clearPendingDriveIntent,
} from "./session.js";
import {
  hasActiveCalendarConnection,
  startGoogleCalendarConnect,
} from "../integrations/calendarConnect.js";
import {
  hasActiveTasksConnection,
  startGoogleTasksConnect,
} from "../integrations/tasksConnect.js";
import {
  hasActiveGithubConnection,
  startGithubConnect,
} from "../integrations/githubConnect.js";
import {
  hasActiveGmailConnection,
  startGmailConnect,
} from "../integrations/gmailConnect.js";
import {
  hasActiveDocsConnection,
  startGoogleDocsConnect,
} from "../integrations/docsConnect.js";
import {
  hasActiveDriveConnection,
  startGoogleDriveConnect,
} from "../integrations/driveConnect.js";
import {
  composeReply,
  getChatReply,
  getChatReplyWithCalendar,
  getChatReplyWithTasks,
  getChatReplyWithGithub,
  getChatReplyWithGmail,
  getChatReplyWithDocs,
  getChatReplyWithDrive,
  isUsableReply,
  looksCalendarRelated,
  looksTasksRelated,
  looksGithubRelated,
  looksGmailRelated,
  looksDocsRelated,
  looksDriveRelated,
  splitIntoBubbles,
} from "../services/llmReplies.js";
import {
  assistantAskedForSearchLocation,
  buildSearchQuery,
  findSearchRequestInHistory,
  looksLikePlaceAnswer,
  replyWithSearch,
} from "../services/search.js";
import {
  loadConversationContext,
  maybeRollConversationSummary,
} from "./context.js";
import { buildContext } from "./contextBuilder.js";
import {
  filterNameMemories,
  maybeSaveConversation,
  retrieveRelevantMemories,
} from "./memoryManager.js";
import { resolvePendingConfirmation } from "./actionConfirm.js";
import { runPlanner } from "./planner.js";
import { runWorkflowIfNeeded } from "./workflow/index.js";
import {
  ensureUser,
  getUserName,
  getUserLastSeen,
  saveMessage,
  updateUserName,
} from "../services/supabase.js";

const RETURN_GAP_MS = 3 * 24 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * New architecture: Context → (Workflow | Planner) → ToolExecutor.
 * Multi-integration asks use workflow; simple asks stay on the planner.
 * Returns a string reply (connect handlers may send Telegram UI themselves).
 */
async function runPlannerTurn(ctx, {
  userMessage,
  previousHistory,
  builtContext,
  memories,
  conversationSummary,
  userName,
  chatId,
  composioUserId,
}) {
  const context = {
    ...builtContext,
    memories,
    userName,
    conversationSummary,
  };

  let result = null;
  try {
    result = await runWorkflowIfNeeded({
      userMessage,
      context,
      history: previousHistory,
      composioUserId,
      trackingId: chatId,
    });
  } catch (err) {
    console.error("Workflow path failed, falling back to planner:", err.message);
    result = null;
  }

  if (!result) {
    result = await runPlanner({
      context,
      userMessage,
      history: previousHistory,
      composioUserId,
      trackingId: chatId,
    });
  }

  const opts = {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  };

  if (result.needsConnect) {
    const pending = result.needsConnect.pendingMessage || userMessage;
    switch (result.needsConnect.type) {
      case "tasks_needs_connect":
        return handleTasksNeedsConnect(ctx, pending, opts);
      case "github_needs_connect":
        return handleGithubNeedsConnect(ctx, pending, opts);
      case "gmail_needs_connect":
        return handleGmailNeedsConnect(ctx, pending, opts);
      case "docs_needs_connect":
        return handleDocsNeedsConnect(ctx, pending, opts);
      case "drive_needs_connect":
        return handleDriveNeedsConnect(ctx, pending, opts);
      case "gdrive_needs_connect":
        return handleGdriveNeedsConnect(ctx, pending, opts);
      case "calendar_needs_connect":
        return handleCalendarNeedsConnect(ctx, pending, opts);
      default:
        return "Couldn't reach that integration — try again?";
    }
  }

  // Model said "reconnect" in plain text without triggering OAuth — send a real link.
  const reconnect = detectReconnectAskFromAssistantReply(result.reply);
  if (reconnect) {
    const pendingByIntegration = {
      tasks: getPendingTasksIntent(composioUserId),
      calendar: getPendingCalendarIntent(composioUserId),
      github: getPendingGithubIntent(composioUserId),
      gmail: getPendingGmailIntent(composioUserId),
      docs: getPendingDocsIntent(composioUserId),
      drive: getPendingDriveIntent(composioUserId),
    };
    const pending = pendingByIntegration[reconnect] || userMessage;
    return dispatchNeedsConnect(ctx, reconnect, pending, opts);
  }

  return result.reply;
}

function detectReconnectAskFromAssistantReply(reply) {
  const t = String(reply || "").toLowerCase();
  if (!t) return null;
  // Only escalate when the model asked the user to reconnect — not normal chat.
  const asksReconnect =
    /\breconnect\b/.test(t) ||
    /\bpermissions?\s+need\b/.test(t) ||
    /\bneed a refresh\b/.test(t) ||
    /\baren'?t linked\b/.test(t) ||
    /\bnot linked\b/.test(t) ||
    /\btap connect\b/.test(t) ||
    /\bconnect below\b/.test(t);
  if (!asksReconnect) return null;
  if (/\btasks?\b/.test(t)) return "tasks";
  if (/\bcalend/.test(t)) return "calendar";
  if (/\bgithub\b/.test(t)) return "github";
  if (/\bdocs?\b/.test(t) || /\bdocuments?\b/.test(t)) return "docs";
  if (/\bdrive\b/.test(t)) return "drive";
  if (/\bgmail\b/.test(t) || /\binbox\b/.test(t) || /\be-?mail\b/.test(t)) {
    return "gmail";
  }
  return null;
}

function looksLikeConnectLinkAsk(text) {
  const t = String(text || "").trim();
  if (!t) return false;
  if (/^(the )?link\??$/i.test(t)) return true;
  if (/^reconnect$/i.test(t)) return true;
  return /\b(give|send|share|show|where's|where is|get)\b.{0,30}\b(link|connect|reconnect)\b/i.test(
    t,
  );
}

function detectReconnectIntegrationFromHistory(history = []) {
  const recent = (Array.isArray(history) ? history : []).slice(-8);
  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = recent[i];
    if (msg?.role !== "assistant") continue;
    const hit = detectReconnectAskFromAssistantReply(msg.content);
    if (hit) return hit;
  }
  // Fall back to last user ask domain.
  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = recent[i];
    if (msg?.role !== "user") continue;
    const c = String(msg.content || "");
    if (looksTasksRelated(c)) return "tasks";
    if (looksCalendarRelated(c)) return "calendar";
    if (looksGithubRelated(c)) return "github";
    if (looksDocsRelated(c)) return "docs";
    if (looksDriveRelated(c)) return "drive";
    if (looksGmailRelated(c)) return "gmail";
  }
  return null;
}

async function dispatchNeedsConnect(ctx, integration, pending, opts) {
  switch (integration) {
    case "tasks":
      return handleTasksNeedsConnect(ctx, pending, opts);
    case "github":
      return handleGithubNeedsConnect(ctx, pending, opts);
    case "gmail":
      return handleGmailNeedsConnect(ctx, pending, opts);
    case "docs":
      return handleDocsNeedsConnect(ctx, pending, opts);
    case "drive":
      return handleGdriveNeedsConnect(ctx, pending, opts);
    case "calendar":
      return handleCalendarNeedsConnect(ctx, pending, opts);
    default:
      return "Couldn't start that connection — try again?";
  }
}

function findLastUserDomainAsk(history, integration) {
  const recent = (Array.isArray(history) ? history : []).slice(-12);
  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = recent[i];
    if (msg?.role !== "user") continue;
    const c = String(msg.content || "");
    if (integration === "tasks" && looksTasksRelated(c)) return c;
    if (integration === "calendar" && looksCalendarRelated(c)) return c;
    if (integration === "github" && looksGithubRelated(c)) return c;
    if (integration === "docs" && looksDocsRelated(c)) return c;
    if (integration === "drive" && looksDriveRelated(c)) return c;
    if (integration === "gmail" && looksGmailRelated(c)) return c;
  }
  return null;
}


function getTypingDelay(text) {
  // Near-instant send — only a tiny stagger between multi-bubble replies.
  return Math.min(180, Math.max(40, text.length * 8));
}

function isNameQuestion(text) {
  let q = text.trim().toLowerCase();

  if (q.endsWith("?") || q.endsWith(".")) {
    q = q.slice(0, -1).trim();
  }

  return (
    q === "what's my name" ||
    q === "whats my name" ||
    q === "what is my name" ||
    q === "do you know my name" ||
    q === "tell me my name"
  );
}

function assistantAskedForName(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role !== "assistant") continue;
    return /\b(your name|what should i call you|what do i call you|what(?:'s| is) your name|don't know your name|don't have your name)\b/i.test(
      msg.content,
    );
  }
  return false;
}

// Only save a captured "name" if it actually looks like a person's name.
// Blocks the class of bug where "It's already 2:34" saved "already 2:34" as
// the user's name because the regex was too permissive.
function looksLikeRealName(candidate) {
  const c = String(candidate || "").trim();
  if (c.length < 2 || c.length > 30) return false;
  if (/\d/.test(c)) return false;
  if (/[?!:;@#$%&*_+={}[\]<>/\\|~`^]/.test(c)) return false;
  if (c.split(/\s+/).length > 3) return false;
  if (!/^[\p{L}\p{M}][\p{L}\p{M}'\-\s]*$/u.test(c)) return false;
  return true;
}

function extractProvidedName(text) {
  const t = String(text || "").trim();
  const patterns = [
    /^(?:my name is|call me|i am|i'm|im)\s+(.+)$/i,
    /^it's\s+(.+)$/i,
  ];

  for (const pattern of patterns) {
    const match = t.match(pattern);
    if (match) {
      const candidate = match[1].replace(/[.!?,]+$/, "").trim();
      if (looksLikeRealName(candidate)) return candidate;
    }
  }

  return null;
}

function looksLikeNameAnswer(text) {
  const t = String(text || "").trim();
  if (t.length < 1 || t.length > 40) return false;
  if (/[?]/.test(t)) return false;
  if (/\b(when|what|why|how|tomorrow|today|weather)\b/i.test(t)) {
    return false;
  }
  if (/^\d+$/.test(t)) return false;
  return /^[\p{L}\p{M}'\-\s]+$/u.test(t);
}

async function resolveAndMaybeSaveUserName(
  chatId,
  userMessage,
  previousHistory,
) {
  let name = await getUserName(chatId);

  const explicit = extractProvidedName(userMessage);
  if (explicit && explicit.length >= 2) {
    const saved = await updateUserName(chatId, explicit);
    if (saved) {
      console.log("User name saved from chat:", saved);
      return saved;
    }
  }

  if (
    !name &&
    looksLikeNameAnswer(userMessage) &&
    looksLikeRealName(userMessage) &&
    assistantAskedForName(previousHistory)
  ) {
    const saved = await updateUserName(chatId, userMessage.trim());
    if (saved) {
      console.log("User name saved from follow-up:", saved);
      return saved;
    }
  }

  return name;
}

async function runSearchReply(
  userMessage,
  previousHistory,
  memories,
  query,
  conversationSummary = null,
  userName = null,
  chatId = null,
) {
  try {
    const reply = await replyWithSearch(
      userMessage,
      previousHistory,
      memories,
      query,
      conversationSummary,
      userName,
      chatId,
    );
    if (isUsableReply(reply) && !/something glitched/i.test(String(reply))) {
      if (chatId) track("search_used", chatId, { query });
      return reply;
    }
    // LLM returned the last-resort glitch string even though Tavily may have
    // succeeded — give a clearer, non-LLM failure message instead.
    console.error("Search reply unusable after LLM compose:", reply);
  } catch (err) {
    console.error("Search error:", err.message);
    if (chatId)
      track("error_occurred", chatId, {
        where: "search",
        message: err.message,
      });
  }

  try {
    return await composeReply(
      { type: "search_failed" },
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    );
  } catch (err) {
    console.error("Search failure compose also failed:", err.message);
    return "couldn't pull that up right now — try again in a sec?";
  }
}

async function sendTelegram(ctx, fn) {
  try {
    return await fn();
  } catch (err) {
    await sleep(800);
    return await fn();
  }
}

async function sendSequence(ctx, messages) {
  for (let i = 0; i < messages.length; i++) {
    try {
      await ctx.sendChatAction("typing");
    } catch {
      // typing indicator is optional — don't fail the reply
    }
    await sleep(getTypingDelay(messages[i]));
    await sendTelegram(ctx, () => ctx.reply(messages[i]));
    if (i < messages.length - 1) await sleep(80);
  }
}

export async function fetchMemories(chatId, query, userName = null) {
  return retrieveRelevantMemories(chatId, query, { userName });
}

// Drop vocative name sprinkles ("hey Anal," / ", Anal") so replies feel like a
// real friend texting — not every bubble addressing them by name.
function stripOverusedName(reply, userName) {
  if (!reply || !userName) return reply;
  const name = String(userName).trim();
  if (name.length < 2) return reply;

  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let text = String(reply);

  // "oh no, Anal, what happened" → "oh no, what happened"
  text = text.replace(new RegExp(`,\\s*${n}\\s*,`, "gi"), ", ");
  // "..., Anal" at end of a bubble / before | / before . ! ?
  text = text.replace(
    new RegExp(`,\\s*${n}\\b\\s*(?=$|\\||[.!?])`, "gi"),
    "",
  );
  // "Anal, ..." leading a bubble
  text = text.replace(new RegExp(`(^|\\|)\\s*${n}\\s*,\\s*`, "gi"), "$1 ");

  text = text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+\|/g, " |")
    .replace(/\|\s+/g, "| ")
    .replace(/\|\s*\|/g, "|")
    .trim();

  if (text !== String(reply)) {
    console.log("Stripped overused name from reply");
  }
  return text;
}

async function sendBubbles(ctx, reply, userName = null) {
  const cleaned = stripOverusedName(reply, userName);
  const bubbles = splitIntoBubbles(cleaned);
  if (bubbles.length === 0) return;
  await sendSequence(ctx, bubbles);
}

function looksLikeCalendarConnectAck(text) {
  return /^(done|ok|okay|connected|linked|finished|ready|i(?:'?m| am) done|all done)[.!]?$/i.test(
    String(text || "").trim(),
  );
}

async function sendCalendarConnectLink(ctx, link) {
  // One message + button under the chat — no menu hunt, no raw URL preview card.
  await ctx.reply(
    "Your Google Calendar isn't linked yet — tap Connect below and I'll finish what you asked right after",
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: "Connect Google Calendar", url: link }],
        ],
      },
      disable_web_page_preview: true,
      link_preview_options: { is_disabled: true },
    },
  );
}

export async function resumePendingCalendarAfterConnect(
  ctx,
  started,
  {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  },
) {
  try {
    await started.waitForConnection(180000);
  } catch (err) {
    console.error("Calendar OAuth wait ended:", err.message);
    return;
  }

  const pending = getPendingCalendarIntent(composioUserId);
  if (!pending) return;

  clearPendingCalendarIntent(composioUserId);

  try {
    await ctx.sendChatAction("typing");
  } catch {
    // optional
  }

  let reply;
  try {
    reply = await getChatReplyWithCalendar(
      pending,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
      composioUserId,
    );
    if (reply && typeof reply === "object" && reply.type === "calendar_needs_connect") {
      reply =
        "Still can't reach your calendar — try the connect link again?";
    }
  } catch (err) {
    console.error("Pending calendar resume failed:", err.message);
    reply = "Linked — but something glitched adding that. say it again?";
  }

  if (!isUsableReply(reply)) {
    reply = "You're linked — want to say that calendar thing again?";
  }

  try {
    await saveMessage(chatId, "assistant", reply);
  } catch (err) {
    console.error("Supabase save failed:", err.message);
  }

  await sendBubbles(ctx, reply, userName);
}

async function handleCalendarNeedsConnect(
  ctx,
  pendingMessage,
  {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  },
) {
  setPendingCalendarIntent(composioUserId, pendingMessage);

  let started = null;
  try {
    started = await startGoogleCalendarConnect(composioUserId, { force: true });
  } catch (err) {
    console.error("Calendar connect link failed:", err.message);
  }

  if (!started?.link) {
    if (started?.alreadyConnected) {
      clearPendingCalendarIntent(composioUserId);
      try {
        const reply = await getChatReplyWithCalendar(
          pendingMessage,
          previousHistory,
          memories,
          conversationSummary,
          userName,
          chatId,
          composioUserId,
        );
        if (typeof reply === "string" && isUsableReply(reply)) {
          await sendBubbles(ctx, reply, userName);
          return reply;
        }
      } catch (err) {
        console.error("Calendar after already-connected failed:", err.message);
      }
    }
    const fallback =
      "Couldn't start the calendar connection — try again in a bit";
    await sendBubbles(ctx, fallback, userName);
    return fallback;
  }

  await sendCalendarConnectLink(ctx, started.link);

  void resumePendingCalendarAfterConnect(ctx, started, {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  });

  return "Your Google Calendar isn't linked yet — tap Connect below and I'll finish what you asked right after";
}

function looksLikeTasksConnectAck(text) {
  return looksLikeCalendarConnectAck(text);
}

async function sendTasksConnectLink(ctx, link) {
  await ctx.reply(
    "Your Google Tasks aren't linked yet — tap Connect below and I'll finish what you asked right after",
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: "Connect Google Tasks", url: link }],
        ],
      },
      disable_web_page_preview: true,
      link_preview_options: { is_disabled: true },
    },
  );
}

export async function resumePendingTasksAfterConnect(
  ctx,
  started,
  {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  },
) {
  try {
    await started.waitForConnection(180000);
  } catch (err) {
    console.error("Tasks OAuth wait ended:", err.message);
    return;
  }

  const pending = getPendingTasksIntent(composioUserId);
  if (!pending) return;

  clearPendingTasksIntent(composioUserId);

  try {
    await ctx.sendChatAction("typing");
  } catch {
    // optional
  }

  let reply;
  try {
    reply = await getChatReplyWithTasks(
      pending,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
      composioUserId,
    );
    if (
      reply &&
      typeof reply === "object" &&
      reply.type === "tasks_needs_connect"
    ) {
      reply = "Still can't reach your tasks — try the connect link again?";
    }
  } catch (err) {
    console.error("Pending tasks resume failed:", err.message);
    reply = "Linked — but something glitched with that task. say it again?";
  }

  if (!isUsableReply(reply)) {
    reply = "You're linked — want to say that tasks thing again?";
  }

  try {
    await saveMessage(chatId, "assistant", reply);
  } catch (err) {
    console.error("Supabase save failed:", err.message);
  }

  await sendBubbles(ctx, reply, userName);
}

async function handleTasksNeedsConnect(
  ctx,
  pendingMessage,
  {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  },
) {
  setPendingTasksIntent(composioUserId, pendingMessage);

  let started = null;
  try {
    started = await startGoogleTasksConnect(composioUserId, { force: true });
  } catch (err) {
    console.error("Tasks connect link failed:", err.message);
  }

  if (!started?.link) {
    if (started?.alreadyConnected) {
      clearPendingTasksIntent(composioUserId);
      try {
        const reply = await getChatReplyWithTasks(
          pendingMessage,
          previousHistory,
          memories,
          conversationSummary,
          userName,
          chatId,
          composioUserId,
        );
        if (typeof reply === "string" && isUsableReply(reply)) {
          await sendBubbles(ctx, reply, userName);
          return reply;
        }
      } catch (err) {
        console.error("Tasks after already-connected failed:", err.message);
      }
    }
    const fallback =
      "Couldn't start the tasks connection — try again in a bit";
    await sendBubbles(ctx, fallback, userName);
    return fallback;
  }

  await sendTasksConnectLink(ctx, started.link);

  void resumePendingTasksAfterConnect(ctx, started, {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  });

  return "Your Google Tasks aren't linked yet — tap Connect below and I'll finish what you asked right after";
}

function looksLikeGmailConnectAck(text) {
  return looksLikeCalendarConnectAck(text);
}

async function sendGmailConnectLink(ctx, link) {
  await ctx.reply(
    "Your Gmail isn't linked yet — tap Connect below and I'll finish what you asked right after",
    {
      reply_markup: {
        inline_keyboard: [[{ text: "Connect Gmail", url: link }]],
      },
      disable_web_page_preview: true,
      link_preview_options: { is_disabled: true },
    },
  );
}

export async function resumePendingGmailAfterConnect(
  ctx,
  started,
  {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  },
) {
  try {
    await started.waitForConnection(180000);
  } catch (err) {
    console.error("Gmail OAuth wait ended:", err.message);
    return;
  }

  const pending = getPendingGmailIntent(composioUserId);
  if (!pending) return;

  clearPendingGmailIntent(composioUserId);

  try {
    await ctx.sendChatAction("typing");
  } catch {
    // optional
  }

  let reply;
  try {
    reply = await getChatReplyWithGmail(
      pending,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
      composioUserId,
    );
    if (
      reply &&
      typeof reply === "object" &&
      reply.type === "gmail_needs_connect"
    ) {
      reply = "Still can't reach your gmail — try the connect link again?";
    }
  } catch (err) {
    console.error("Pending gmail resume failed:", err.message);
    reply = "Linked — but something glitched with that gmail ask. say it again?";
  }

  if (!isUsableReply(reply)) {
    reply = "You're linked — want to say that gmail thing again?";
  }

  try {
    await saveMessage(chatId, "assistant", reply);
  } catch (err) {
    console.error("Supabase save failed:", err.message);
  }

  await sendBubbles(ctx, reply, userName);
}

async function handleGmailNeedsConnect(
  ctx,
  pendingMessage,
  {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  },
) {
  setPendingGmailIntent(composioUserId, pendingMessage);

  let started = null;
  try {
    started = await startGmailConnect(composioUserId, { force: true });
  } catch (err) {
    console.error("Gmail connect link failed:", err.message);
  }

  if (!started?.link) {
    if (started?.alreadyConnected) {
      clearPendingGmailIntent(composioUserId);
      try {
        const reply = await getChatReplyWithGmail(
          pendingMessage,
          previousHistory,
          memories,
          conversationSummary,
          userName,
          chatId,
          composioUserId,
        );
        if (typeof reply === "string" && isUsableReply(reply)) {
          await sendBubbles(ctx, reply, userName);
          return reply;
        }
      } catch (err) {
        console.error("Gmail after already-connected failed:", err.message);
      }
    }
    const fallback =
      "Couldn't start the gmail connection — try again in a bit";
    await sendBubbles(ctx, fallback, userName);
    return fallback;
  }

  await sendGmailConnectLink(ctx, started.link);

  void resumePendingGmailAfterConnect(ctx, started, {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  });

  return "Your Gmail isn't linked yet — tap Connect below and I'll finish what you asked right after";
}

function looksLikeDocsConnectAck(text) {
  return looksLikeCalendarConnectAck(text);
}

async function sendDocsConnectLink(ctx, link) {
  await ctx.reply(
    "Your Google Docs aren't linked yet — tap Connect below and I'll finish what you asked right after",
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: "Connect Google Docs", url: link }],
        ],
      },
      disable_web_page_preview: true,
      link_preview_options: { is_disabled: true },
    },
  );
}

export async function resumePendingDocsAfterConnect(
  ctx,
  started,
  {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  },
) {
  try {
    await started.waitForConnection(180000);
  } catch (err) {
    console.error("Docs OAuth wait ended:", err.message);
    return;
  }

  const pending = getPendingDocsIntent(composioUserId);
  if (!pending) return;

  clearPendingDocsIntent(composioUserId);

  try {
    await ctx.sendChatAction("typing");
  } catch {
    // optional
  }

  let reply;
  try {
    reply = await getChatReplyWithDocs(
      pending,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
      composioUserId,
    );
    if (
      reply &&
      typeof reply === "object" &&
      (reply.type === "docs_needs_connect" ||
        reply.type === "drive_needs_connect")
    ) {
      reply =
        reply.type === "drive_needs_connect"
          ? "still need drive access for that delete — try the connect link again?"
          : "Still can't reach your google docs — try the connect link again?";
    }
  } catch (err) {
    console.error("Pending docs resume failed:", err.message);
    reply = "Linked — but something glitched with that doc. say it again?";
  }

  if (!isUsableReply(reply)) {
    reply = "You're linked — want to say that docs thing again?";
  }

  try {
    await saveMessage(chatId, "assistant", reply);
  } catch (err) {
    console.error("Supabase save failed:", err.message);
  }

  await sendBubbles(ctx, reply, userName);
}

async function handleDocsNeedsConnect(
  ctx,
  pendingMessage,
  {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  },
) {
  setPendingDocsIntent(composioUserId, pendingMessage);

  let started = null;
  try {
    started = await startGoogleDocsConnect(composioUserId, { force: true });
  } catch (err) {
    console.error("Docs connect link failed:", err.message);
  }

  if (!started?.link) {
    if (started?.alreadyConnected) {
      clearPendingDocsIntent(composioUserId);
      try {
        const reply = await getChatReplyWithDocs(
          pendingMessage,
          previousHistory,
          memories,
          conversationSummary,
          userName,
          chatId,
          composioUserId,
        );
        if (typeof reply === "string" && isUsableReply(reply)) {
          await sendBubbles(ctx, reply, userName);
          return reply;
        }
      } catch (err) {
        console.error("Docs after already-connected failed:", err.message);
      }
    }
    const fallback =
      "Couldn't start the docs connection — try again in a bit";
    await sendBubbles(ctx, fallback, userName);
    return fallback;
  }

  await sendDocsConnectLink(ctx, started.link);

  void resumePendingDocsAfterConnect(ctx, started, {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  });

  return "Your Google Docs aren't linked yet — tap Connect below and I'll finish what you asked right after";
}

function looksLikeGdriveConnectAck(text) {
  return looksLikeCalendarConnectAck(text);
}

async function sendGdriveConnectLink(ctx, link) {
  await ctx.reply(
    "Your Google Drive isn't linked yet — tap Connect below and I'll finish what you asked right after",
    {
      reply_markup: {
        inline_keyboard: [[{ text: "Connect Google Drive", url: link }]],
      },
      disable_web_page_preview: true,
      link_preview_options: { is_disabled: true },
    },
  );
}

export async function resumePendingGdriveAfterConnect(
  ctx,
  started,
  {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  },
) {
  try {
    await started.waitForConnection(180000);
  } catch (err) {
    console.error("Gdrive OAuth wait ended:", err.message);
    return;
  }

  const pending = getPendingDriveIntent(composioUserId);
  if (!pending) return;

  clearPendingDriveIntent(composioUserId);

  try {
    await ctx.sendChatAction("typing");
  } catch {
    // optional
  }

  let reply;
  try {
    reply = await getChatReplyWithDrive(
      pending,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
      composioUserId,
    );
    if (
      reply &&
      typeof reply === "object" &&
      reply.type === "gdrive_needs_connect"
    ) {
      reply = "Still can't reach your drive — try the connect link again?";
    }
  } catch (err) {
    console.error("Pending drive resume failed:", err.message);
    reply = "Linked — but something glitched with that drive ask. say it again?";
  }

  if (!isUsableReply(reply)) {
    reply = "You're linked — want to say that drive thing again?";
  }

  try {
    await saveMessage(chatId, "assistant", reply);
  } catch (err) {
    console.error("Supabase save failed:", err.message);
  }

  await sendBubbles(ctx, reply, userName);
}

async function handleGdriveNeedsConnect(
  ctx,
  pendingMessage,
  {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  },
) {
  setPendingDriveIntent(composioUserId, pendingMessage);

  let started = null;
  try {
    started = await startGoogleDriveConnect(composioUserId, { force: true });
  } catch (err) {
    console.error("Gdrive connect link failed:", err.message);
  }

  if (!started?.link) {
    if (started?.alreadyConnected) {
      clearPendingDriveIntent(composioUserId);
      try {
        const reply = await getChatReplyWithDrive(
          pendingMessage,
          previousHistory,
          memories,
          conversationSummary,
          userName,
          chatId,
          composioUserId,
        );
        if (typeof reply === "string" && isUsableReply(reply)) {
          await sendBubbles(ctx, reply, userName);
          return reply;
        }
      } catch (err) {
        console.error("Drive after already-connected failed:", err.message);
      }
    }
    const fallback =
      "Couldn't start the drive connection — try again in a bit";
    await sendBubbles(ctx, fallback, userName);
    return fallback;
  }

  await sendGdriveConnectLink(ctx, started.link);

  void resumePendingGdriveAfterConnect(ctx, started, {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  });

  return "Your Google Drive isn't linked yet — tap Connect below and I'll finish what you asked right after";
}

async function sendDriveConnectLink(ctx, link) {
  await ctx.reply(
    "to delete google docs i need drive access — tap Connect below and i'll finish what you asked right after",
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: "Connect Google Drive", url: link }],
        ],
      },
      disable_web_page_preview: true,
      link_preview_options: { is_disabled: true },
    },
  );
}

async function handleDriveNeedsConnect(
  ctx,
  pendingMessage,
  {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  },
) {
  setPendingDocsIntent(composioUserId, pendingMessage);

  let started = null;
  try {
    started = await startGoogleDriveConnect(composioUserId, { force: true });
  } catch (err) {
    console.error("Drive connect link failed:", err.message);
  }

  if (!started?.link) {
    if (started?.alreadyConnected) {
      clearPendingDocsIntent(composioUserId);
      try {
        const reply = await getChatReplyWithDocs(
          pendingMessage,
          previousHistory,
          memories,
          conversationSummary,
          userName,
          chatId,
          composioUserId,
        );
        if (typeof reply === "string" && isUsableReply(reply)) {
          await sendBubbles(ctx, reply, userName);
          return reply;
        }
        if (
          reply &&
          typeof reply === "object" &&
          reply.type === "drive_needs_connect"
        ) {
          // fall through to fallback
        }
      } catch (err) {
        console.error("Docs after drive already-connected failed:", err.message);
      }
    }
    const fallback =
      "Couldn't start the drive connection — try again in a bit";
    await sendBubbles(ctx, fallback, userName);
    return fallback;
  }

  await sendDriveConnectLink(ctx, started.link);

  // After Drive OAuth, resume the pending docs delete ask.
  void resumePendingDocsAfterConnect(ctx, started, {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  });

  return "to delete google docs i need drive access — tap Connect below and i'll finish what you asked right after";
}

function looksLikeGithubConnectAck(text) {
  return looksLikeCalendarConnectAck(text);
}

async function sendGithubConnectLink(ctx, link) {
  await ctx.reply(
    "Your GitHub isn't linked yet — tap Connect below and I'll finish what you asked right after",
    {
      reply_markup: {
        inline_keyboard: [[{ text: "Connect GitHub", url: link }]],
      },
      disable_web_page_preview: true,
      link_preview_options: { is_disabled: true },
    },
  );
}

export async function resumePendingGithubAfterConnect(
  ctx,
  started,
  {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  },
) {
  try {
    await started.waitForConnection(180000);
  } catch (err) {
    console.error("Github OAuth wait ended:", err.message);
    return;
  }

  const pending = getPendingGithubIntent(composioUserId);
  if (!pending) return;

  clearPendingGithubIntent(composioUserId);

  try {
    await ctx.sendChatAction("typing");
  } catch {
    // optional
  }

  let reply;
  try {
    reply = await getChatReplyWithGithub(
      pending,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
      composioUserId,
    );
    if (
      reply &&
      typeof reply === "object" &&
      reply.type === "github_needs_connect"
    ) {
      reply = "Still can't reach your github — try the connect link again?";
    }
  } catch (err) {
    console.error("Pending github resume failed:", err.message);
    reply = "Linked — but something glitched with that github ask. say it again?";
  }

  if (!isUsableReply(reply)) {
    reply = "You're linked — want to say that github thing again?";
  }

  try {
    await saveMessage(chatId, "assistant", reply);
  } catch (err) {
    console.error("Supabase save failed:", err.message);
  }

  await sendBubbles(ctx, reply, userName);
}

async function handleGithubNeedsConnect(
  ctx,
  pendingMessage,
  {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  },
) {
  setPendingGithubIntent(composioUserId, pendingMessage);

  let started = null;
  try {
    started = await startGithubConnect(composioUserId, { force: true });
  } catch (err) {
    console.error("Github connect link failed:", err.message);
  }

  if (!started?.link) {
    if (started?.alreadyConnected) {
      clearPendingGithubIntent(composioUserId);
      try {
        const reply = await getChatReplyWithGithub(
          pendingMessage,
          previousHistory,
          memories,
          conversationSummary,
          userName,
          chatId,
          composioUserId,
        );
        if (typeof reply === "string" && isUsableReply(reply)) {
          await sendBubbles(ctx, reply, userName);
          return reply;
        }
      } catch (err) {
        console.error("Github after already-connected failed:", err.message);
      }
    }
    const fallback =
      "Couldn't start the github connection — try again in a bit";
    await sendBubbles(ctx, fallback, userName);
    return fallback;
  }

  await sendGithubConnectLink(ctx, started.link);

  void resumePendingGithubAfterConnect(ctx, started, {
    chatId,
    composioUserId,
    previousHistory,
    memories,
    conversationSummary,
    userName,
  });

  return "Your GitHub isn't linked yet — tap Connect below and I'll finish what you asked right after";
}

export async function sendEventReply(ctx, event, userMessage = "") {
  const chatId = ctx.chat.id;
  await ensureUser(chatId, ctx.from.first_name, ctx.from.username);

  if (userMessage) {
    await saveMessage(chatId, "user", userMessage);
  }

  const { recentMessages, summary: conversationSummary } =
    await loadConversationContext(chatId);
  const userName = await getUserName(chatId);
  const reply = await composeReply(
    event,
    userMessage,
    recentMessages.slice(0, -1),
    await fetchMemories(chatId, userMessage, userName),
    conversationSummary,
    userName,
    chatId,
  );

  await saveMessage(chatId, "assistant", reply);

  try {
    await maybeSaveConversation(chatId, userMessage, reply);
  } catch (err) {
    console.error("Mem0 save error:", err.message);
  }

  await sendBubbles(ctx, reply, userName);
  void maybeRollConversationSummary(chatId);
}

export async function sendErrorReply(ctx, userMessage = "") {
  try {
    const chatId = ctx.chat.id;
    track("error_occurred", chatId, { where: "error_reply" });
    const { recentMessages, summary: conversationSummary } =
      await loadConversationContext(chatId);
    const userName = await getUserName(chatId);
    const reply = await composeReply(
      { type: "error_generic" },
      userMessage,
      recentMessages.slice(0, -1),
      await fetchMemories(chatId, userMessage, userName),
      conversationSummary,
      userName,
      chatId,
    );
    await sendBubbles(ctx, reply, userName);
  } catch (sendErr) {
    console.error("Failed to send error reply:", sendErr.message);
    try {
      await ctx.reply("ugh something broke on my end — try again?");
    } catch {
      // give up
    }
  }
}

export async function handleTextTurn(ctx, userMessage) {
  const chatId = ctx.chat.id;
  // Composio accounts are per Telegram user (from.id), not per chat — same
  // identity /connect_calendar uses in commands.js.
  const composioUserId = ctx.from?.id != null ? String(ctx.from.id) : null;

  // Telegram typing lasts ~5s — keep refreshing until we finish the reply.
  const stopTyping = startChatActionPulse(ctx, "typing", 4000);

  try {
  const lastSeen = await getUserLastSeen(chatId);
  track("message_received", chatId);

  if (lastSeen) {
    const gapMs = Date.now() - new Date(lastSeen).getTime();
    if (gapMs > RETURN_GAP_MS) {
      track("user_returned", chatId, {
        days_away: Math.round(gapMs / (24 * 60 * 60 * 1000)),
      });
    }
  }

  await ensureUser(chatId, ctx.from.first_name, ctx.from.username);

  await saveMessage(chatId, "user", userMessage);

  const conversation = await loadConversationContext(chatId);
  const previousHistory = conversation.recentMessages.slice(0, -1);

  // Name resolve + ContextBuilder (memory / tz / integrations) in parallel —
  // same Mem0 race + filters as before; name filter applied after resolve.
  const [userName, builtContext] = await Promise.all([
    resolveAndMaybeSaveUserName(chatId, userMessage, previousHistory),
    buildContext({
      chatId,
      query: userMessage,
      userName: null,
      composioUserId,
      conversation,
      includeIntegrations: true,
    }),
  ]);
  const recentMessages = builtContext.recentMessages;
  const conversationSummary = builtContext.conversationSummary;
  const memories = filterNameMemories(builtContext.memories, userName);

  let reply;

  // Yes / Edit / Cancel for a mutating action waiting on confirmation.
  if (!reply && composioUserId) {
    try {
      const confirmed = await resolvePendingConfirmation({
        userId: composioUserId,
        userMessage,
        timezone: builtContext?.timezone || null,
      });
      if (confirmed?.needsConnect) {
        const pending =
          confirmed.needsConnect.pendingMessage || userMessage;
        const rawType = String(confirmed.needsConnect.type || "");
        const integration =
          confirmed.needsConnect.integration ||
          rawType.replace(/_needs_connect$/, "") ||
          "gmail";
        reply = await dispatchNeedsConnect(ctx, integration, pending, {
          chatId,
          composioUserId,
          previousHistory,
          memories,
          conversationSummary,
          userName,
        });
      } else if (confirmed?.reply) {
        reply = confirmed.reply;
      }
    } catch (err) {
      console.error("Pending action confirm failed:", err.message);
    }
  }

  // "give the link" after a reconnect hint — send a real OAuth button, don't loop text.
  if (!reply && composioUserId && looksLikeConnectLinkAsk(userMessage)) {
    const integration = detectReconnectIntegrationFromHistory(previousHistory);
    if (integration) {
      const pendingByIntegration = {
        tasks: getPendingTasksIntent(composioUserId),
        calendar: getPendingCalendarIntent(composioUserId),
        github: getPendingGithubIntent(composioUserId),
        gmail: getPendingGmailIntent(composioUserId),
        docs: getPendingDocsIntent(composioUserId),
        drive: getPendingDriveIntent(composioUserId),
      };
      const pending =
        pendingByIntegration[integration] ||
        findLastUserDomainAsk(previousHistory, integration) ||
        userMessage;
      try {
        reply = await dispatchNeedsConnect(ctx, integration, pending, {
          chatId,
          composioUserId,
          previousHistory,
          memories,
          conversationSummary,
          userName,
        });
      } catch (err) {
        console.error("Connect link ask failed:", err.message);
        reply = null;
      }
    }
  }

  // If they linked Google Tasks and still have a pending ask, finish that first.
  const pendingTasks = composioUserId
    ? getPendingTasksIntent(composioUserId)
    : null;
  if (pendingTasks) {
    let connected = false;
    try {
      connected = await hasActiveTasksConnection(composioUserId);
    } catch (err) {
      console.error("Tasks connection check failed:", err.message);
    }

    if (connected) {
      clearPendingTasksIntent(composioUserId);
      const intent =
        looksTasksRelated(userMessage, previousHistory) &&
        !looksLikeTasksConnectAck(userMessage)
          ? userMessage
          : pendingTasks;

      try {
        reply = await runPlannerTurn(ctx, {
          userMessage: intent,
          previousHistory,
          builtContext,
          memories,
          conversationSummary,
          userName,
          chatId,
          composioUserId,
        });
      } catch (err) {
        console.error("Pending tasks fulfill failed:", err.message);
        reply = null;
      }
    }
  }

  // If they linked Google Docs and still have a pending ask, finish that.
  const pendingDocs = composioUserId
    ? getPendingDocsIntent(composioUserId)
    : null;
  if (!reply && pendingDocs) {
    let connected = false;
    try {
      connected = await hasActiveDocsConnection(composioUserId);
    } catch (err) {
      console.error("Docs connection check failed:", err.message);
    }

    if (connected) {
      clearPendingDocsIntent(composioUserId);
      const intent =
        looksDocsRelated(userMessage, previousHistory) &&
        !looksLikeDocsConnectAck(userMessage)
          ? userMessage
          : pendingDocs;

      try {
        reply = await getChatReplyWithDocs(
          intent,
          previousHistory,
          memories,
          conversationSummary,
          userName,
          chatId,
          composioUserId,
        );
        if (
          reply &&
          typeof reply === "object" &&
          reply.type === "docs_needs_connect"
        ) {
          reply = await handleDocsNeedsConnect(ctx, intent, {
            chatId,
            composioUserId,
            previousHistory,
            memories,
            conversationSummary,
            userName,
          });
        }
        if (
          reply &&
          typeof reply === "object" &&
          reply.type === "drive_needs_connect"
        ) {
          reply = await handleDriveNeedsConnect(ctx, intent, {
            chatId,
            composioUserId,
            previousHistory,
            memories,
            conversationSummary,
            userName,
          });
        }
      } catch (err) {
        console.error("Pending docs fulfill failed:", err.message);
        reply = null;
      }
    }
  }

  // If they linked Google Drive and still have a pending ask, finish that.
  const pendingGdrive = composioUserId
    ? getPendingDriveIntent(composioUserId)
    : null;
  if (!reply && pendingGdrive) {
    let connected = false;
    try {
      connected = await hasActiveDriveConnection(composioUserId);
    } catch (err) {
      console.error("Drive connection check failed:", err.message);
    }

    if (connected) {
      clearPendingDriveIntent(composioUserId);
      const intent =
        looksDriveRelated(userMessage, previousHistory) &&
        !looksLikeGdriveConnectAck(userMessage)
          ? userMessage
          : pendingGdrive;

      try {
        reply = await getChatReplyWithDrive(
          intent,
          previousHistory,
          memories,
          conversationSummary,
          userName,
          chatId,
          composioUserId,
        );
        if (
          reply &&
          typeof reply === "object" &&
          reply.type === "gdrive_needs_connect"
        ) {
          reply = await handleGdriveNeedsConnect(ctx, intent, {
            chatId,
            composioUserId,
            previousHistory,
            memories,
            conversationSummary,
            userName,
          });
        }
      } catch (err) {
        console.error("Pending drive fulfill failed:", err.message);
        reply = null;
      }
    }
  }

  // If they linked Gmail and still have a pending ask, finish that.
  const pendingGmail = composioUserId
    ? getPendingGmailIntent(composioUserId)
    : null;
  if (!reply && pendingGmail) {
    let connected = false;
    try {
      connected = await hasActiveGmailConnection(composioUserId);
    } catch (err) {
      console.error("Gmail connection check failed:", err.message);
    }

    if (connected) {
      clearPendingGmailIntent(composioUserId);
      const intent =
        looksGmailRelated(userMessage, previousHistory) &&
        !looksLikeGmailConnectAck(userMessage)
          ? userMessage
          : pendingGmail;

      try {
        reply = await getChatReplyWithGmail(
          intent,
          previousHistory,
          memories,
          conversationSummary,
          userName,
          chatId,
          composioUserId,
        );
        if (
          reply &&
          typeof reply === "object" &&
          reply.type === "gmail_needs_connect"
        ) {
          reply = await handleGmailNeedsConnect(ctx, intent, {
            chatId,
            composioUserId,
            previousHistory,
            memories,
            conversationSummary,
            userName,
          });
        }
      } catch (err) {
        console.error("Pending gmail fulfill failed:", err.message);
        reply = null;
      }
    }
  }

  // If they linked GitHub and still have a pending ask, finish that.
  const pendingGithub = composioUserId
    ? getPendingGithubIntent(composioUserId)
    : null;
  if (!reply && pendingGithub) {
    let connected = false;
    try {
      connected = await hasActiveGithubConnection(composioUserId);
    } catch (err) {
      console.error("Github connection check failed:", err.message);
    }

    if (connected) {
      clearPendingGithubIntent(composioUserId);
      const intent =
        looksGithubRelated(userMessage, previousHistory) &&
        !looksLikeGithubConnectAck(userMessage)
          ? userMessage
          : pendingGithub;

      try {
        reply = await getChatReplyWithGithub(
          intent,
          previousHistory,
          memories,
          conversationSummary,
          userName,
          chatId,
          composioUserId,
        );
        if (
          reply &&
          typeof reply === "object" &&
          reply.type === "github_needs_connect"
        ) {
          reply = await handleGithubNeedsConnect(ctx, intent, {
            chatId,
            composioUserId,
            previousHistory,
            memories,
            conversationSummary,
            userName,
          });
        }
      } catch (err) {
        console.error("Pending github fulfill failed:", err.message);
        reply = null;
      }
    }
  }

  // If they linked Google Calendar and still have a pending ask (e.g. "add
  // dentist"), finish that instead of making them type it again.
  const pendingCalendar = composioUserId
    ? getPendingCalendarIntent(composioUserId)
    : null;
  if (!reply && pendingCalendar) {
    let connected = false;
    try {
      connected = await hasActiveCalendarConnection(composioUserId);
    } catch (err) {
      console.error("Calendar connection check failed:", err.message);
    }

    if (connected) {
      clearPendingCalendarIntent(composioUserId);
      const intent =
        looksCalendarRelated(userMessage, previousHistory) &&
        !looksLikeCalendarConnectAck(userMessage)
          ? userMessage
          : pendingCalendar;

      try {
        reply = await getChatReplyWithCalendar(
          intent,
          previousHistory,
          memories,
          conversationSummary,
          userName,
          chatId,
          composioUserId,
        );
        if (
          reply &&
          typeof reply === "object" &&
          reply.type === "calendar_needs_connect"
        ) {
          reply = await handleCalendarNeedsConnect(ctx, intent, {
            chatId,
            composioUserId,
            previousHistory,
            memories,
            conversationSummary,
            userName,
          });
        }
      } catch (err) {
        console.error("Pending calendar fulfill failed:", err.message);
        reply = null;
      }
    }
  }

  if (!reply && isNameQuestion(userMessage)) {
    reply = await composeReply(
      userName
        ? { type: "name_known", name: userName }
        : { type: "name_unknown" },
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    );
  } else if (
    !reply &&
    looksLikePlaceAnswer(userMessage) &&
    assistantAskedForSearchLocation(previousHistory)
  ) {
    const original = findSearchRequestInHistory(previousHistory);
    const query = buildSearchQuery(userMessage, original || userMessage);
    // Remember the city the user just gave so later "here"/"my city" queries
    // in the same conversation stay on this city, not a stale memory.
    setCurrentCity(chatId, userMessage);
    console.log("Search recovered from place follow-up:", query);

    reply = await runSearchReply(
      userMessage,
      previousHistory,
      memories,
      query,
      conversationSummary,
      userName,
      chatId,
    );
  } else if (!reply) {
    // Target architecture: ContextBuilder → Planner → ToolExecutor.
    reply = await runPlannerTurn(ctx, {
      userMessage,
      previousHistory,
      builtContext,
      memories,
      conversationSummary,
      userName,
      chatId,
      composioUserId,
    });
  }

  if (!isUsableReply(reply)) {
    try {
      reply = await getChatReply(
        userMessage,
        previousHistory,
        memories,
        conversationSummary,
        userName,
        chatId,
      );
    } catch (err) {
      console.error("Chat fallback failed:", err.message);
      track("error_occurred", chatId, {
        where: "chat_fallback",
        message: err.message,
      });
      reply = "hey — something glitched on my end. try again?";
    }
  }

  // Last-resort guard: never Telegram "[object Object]".
  if (typeof reply !== "string") {
    console.error(
      "Non-string reply leaked before send:",
      reply?.type || typeof reply,
    );
    reply = "hey — something glitched on my end. try again?";
  }

  try {
    await saveMessage(chatId, "assistant", reply);
  } catch (err) {
    console.error("Supabase save failed:", err.message);
  }

  try {
    await maybeSaveConversation(chatId, userMessage, reply);
  } catch (err) {
    console.error("Mem0 save error:", err.message);
  }

  // Connect flow already sent its own message + button.
  if (
    typeof reply === "string" &&
    (reply.includes("tap Connect below") ||
      reply.includes("aren't linked yet — tap Connect"))
  ) {
    // Still save history above; skip duplicate send.
  } else {
    await sendBubbles(ctx, reply, userName);
  }
  void maybeRollConversationSummary(chatId);
  } finally {
    stopTyping();
  }
}
