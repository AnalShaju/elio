import express from "express";
import { Telegraf } from "telegraf";
import dotenv from "dotenv";
import { track, shutdownAnalytics } from "./lib/posthog.js";
import {
  getCurrentCity,
  setCurrentCity,
  getPendingCalendarIntent,
  setPendingCalendarIntent,
  clearPendingCalendarIntent,
  getPendingTasksIntent,
  setPendingTasksIntent,
  clearPendingTasksIntent,
  getPendingDocsIntent,
  setPendingDocsIntent,
  clearPendingDocsIntent,
  getPendingGithubIntent,
  setPendingGithubIntent,
  clearPendingGithubIntent,
  getPendingDriveIntent,
  setPendingDriveIntent,
  clearPendingDriveIntent,
} from "./lib/session.js";
import {
  hasActiveCalendarConnection,
  startGoogleCalendarConnect,
} from "./lib/calendarConnect.js";
import {
  hasActiveTasksConnection,
  startGoogleTasksConnect,
} from "./lib/tasksConnect.js";
import {
  hasActiveDocsConnection,
  startGoogleDocsConnect,
} from "./lib/docsConnect.js";
import {
  hasActiveDriveConnection,
  startGoogleDriveConnect,
} from "./lib/driveConnect.js";
import {
  hasActiveGithubConnection,
  startGithubConnect,
} from "./lib/githubConnect.js";
import {
  composeReply,
  decideMessage,
  getChatReply,
  getChatReplyWithCalendar,
  getChatReplyWithTasks,
  getChatReplyWithDocs,
  getChatReplyWithGithub,
  getChatReplyWithDrive,
  isUsableReply,
  looksCalendarRelated,
  looksTasksRelated,
  looksDocsRelated,
  looksGithubRelated,
  looksDriveRelated,
  splitIntoBubbles,
} from "./llm.js";
import {
  assistantAskedForSearchLocation,
  buildSearchQuery,
  findSearchRequestInHistory,
  looksLikePlaceAnswer,
  replyWithSearch,
  searchQueryNeedsLocation,
} from "./search.js";
import { retrieveMemory, saveConversation } from "./memory.js";
import { registerBotMenu, registerCommands } from "./commands.js";
import {
  loadConversationContext,
  maybeRollConversationSummary,
} from "./context.js";
import {
  ensureUser,
  getUserName,
  getUserLastSeen,
  saveMessage,
  updateUserName,
} from "./supabase.js";

dotenv.config();

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const WEBHOOK_URL = process.env.WEBHOOK_URL?.replace(/\/$/, "");
const PORT = 3001;
const WEBHOOK_PATH = "/webhook";
const DEBOUNCE_MS = 120;
const RETURN_GAP_MS = 3 * 24 * 60 * 60 * 1000; // 3 days quiet → counts as "came back"

const messageBuffers = new Map();

if (!BOT_TOKEN || !WEBHOOK_URL || !process.env.OPENROUTER_API_KEY) {
  console.error(
    "Missing TELEGRAM_BOT_TOKEN, WEBHOOK_URL, or OPENROUTER_API_KEY in .env",
  );
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

function filterNameMemories(memories, userName) {
  if (!userName) return memories;
  // users.name is authoritative — drop Mem0 name facts so they can't override it.
  return memories.filter((item) => {
    const s = String(item).toLowerCase();
    return !/\b(user(?:'s)? name|their name is|name is|called them)\b/.test(s);
  });
}

// The city the user just confirmed in this conversation outranks stored
// location memories. Drop any Mem0 fact that reads like a location claim but
// doesn't mention the current city — otherwise it can leak into "here"/"my
// city" answers (e.g. a stale "user lives in pune" overriding a fresh
// bangalore).
function filterCityMemories(memories, currentCity) {
  if (!currentCity) return memories;
  const cityLower = currentCity.toLowerCase();
  const locationPhrase =
    /\b(lives?\s+in|from|based\s+in|located\s+in|resides?\s+in|city\s+is|hometown|home\s+is)\b/;
  return memories.filter((item) => {
    const s = String(item).toLowerCase();
    if (!locationPhrase.test(s)) return true;
    return s.includes(cityLower);
  });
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

function joinReplies(parts) {
  return parts
    .filter((part) => isUsableReply(part))
    .map((part) => String(part).trim())
    .filter(Boolean)
    .join(" | ");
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

async function fulfillSearchDecision(
  decision,
  userMessage,
  previousHistory,
  memories,
  conversationSummary = null,
  userName = null,
  chatId = null,
) {
  if (searchQueryNeedsLocation(decision.query)) {
    return composeReply(
      { type: "search_location_needed", topic: decision.query },
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    );
  }

  return runSearchReply(
    userMessage,
    previousHistory,
    memories,
    decision.query,
    conversationSummary,
    userName,
    chatId,
  );
}

async function fulfillRoutedDecision(
  chatId,
  decision,
  userMessage,
  previousHistory,
  memories,
  { conversationSummary = null, userName = null } = {},
) {
  if (decision.type === "ask") {
    return decision.reply;
  }

  if (decision.type === "search") {
    return fulfillSearchDecision(
      decision,
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    );
  }

  if (decision.type === "chat") {
    return decision.reply;
  }

  if (decision.type === "calendar_needs_connect") {
    return decision;
  }

  if (decision.type === "tasks_needs_connect") {
    return decision;
  }

  if (decision.type === "docs_needs_connect") {
    return decision;
  }

  if (decision.type === "drive_needs_connect") {
    return decision;
  }

  if (decision.type === "github_needs_connect") {
    return decision;
  }

  if (decision.type === "gdrive_needs_connect") {
    return decision;
  }

  return decision.reply ?? null;
}

async function fulfillMultiDecision(
  chatId,
  actions,
  userMessage,
  previousHistory,
  memories,
  conversationSummary = null,
  userName = null,
) {
  const parts = [];

  for (const action of actions) {
    const part = await fulfillRoutedDecision(
      chatId,
      action,
      userMessage,
      previousHistory,
      memories,
      { conversationSummary, userName },
    );
    if (isUsableReply(part)) {
      parts.push(part);
    }
  }

  return joinReplies(parts);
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

async function fetchMemories(chatId, query, userName = null) {
  const currentCity = getCurrentCity(chatId);
  try {
    // Cap Mem0 wait so a slow memory API can't stall every reply.
    const raw = await Promise.race([
      retrieveMemory(chatId, query),
      new Promise((resolve) => setTimeout(() => resolve([]), 1200)),
    ]);
    return filterCityMemories(filterNameMemories(raw, userName), currentCity);
  } catch (err) {
    console.error("Mem0 retrieve error:", err.message);
    return filterCityMemories(filterNameMemories([], userName), currentCity);
  }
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
    "your google calendar isn't linked yet — tap Connect below and i'll finish what you asked right after",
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

async function resumePendingCalendarAfterConnect(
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
        "still can't reach your calendar — try the connect link again?";
    }
  } catch (err) {
    console.error("Pending calendar resume failed:", err.message);
    reply = "linked — but something glitched adding that. say it again?";
  }

  if (!isUsableReply(reply)) {
    reply = "you're linked — want to say that calendar thing again?";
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
    started = await startGoogleCalendarConnect(composioUserId);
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
      "couldn't start the calendar connection — try again in a bit";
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

  return "your google calendar isn't linked yet — tap Connect below and i'll finish what you asked right after";
}

function looksLikeTasksConnectAck(text) {
  return looksLikeCalendarConnectAck(text);
}

async function sendTasksConnectLink(ctx, link) {
  await ctx.reply(
    "your google tasks aren't linked yet — tap Connect below and i'll finish what you asked right after",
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

async function resumePendingTasksAfterConnect(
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
      reply = "still can't reach your tasks — try the connect link again?";
    }
  } catch (err) {
    console.error("Pending tasks resume failed:", err.message);
    reply = "linked — but something glitched with that task. say it again?";
  }

  if (!isUsableReply(reply)) {
    reply = "you're linked — want to say that tasks thing again?";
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
    started = await startGoogleTasksConnect(composioUserId);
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
      "couldn't start the tasks connection — try again in a bit";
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

  return "your google tasks aren't linked yet — tap Connect below and i'll finish what you asked right after";
}

function looksLikeDocsConnectAck(text) {
  return looksLikeCalendarConnectAck(text);
}

async function sendDocsConnectLink(ctx, link) {
  await ctx.reply(
    "your google docs aren't linked yet — tap Connect below and i'll finish what you asked right after",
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

async function resumePendingDocsAfterConnect(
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
          : "still can't reach your google docs — try the connect link again?";
    }
  } catch (err) {
    console.error("Pending docs resume failed:", err.message);
    reply = "linked — but something glitched with that doc. say it again?";
  }

  if (!isUsableReply(reply)) {
    reply = "you're linked — want to say that docs thing again?";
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
    started = await startGoogleDocsConnect(composioUserId);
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
      "couldn't start the docs connection — try again in a bit";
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

  return "your google docs aren't linked yet — tap Connect below and i'll finish what you asked right after";
}

function looksLikeGithubConnectAck(text) {
  return looksLikeCalendarConnectAck(text);
}

async function sendGithubConnectLink(ctx, link) {
  await ctx.reply(
    "your github isn't linked yet — tap Connect below and i'll finish what you asked right after",
    {
      reply_markup: {
        inline_keyboard: [[{ text: "Connect GitHub", url: link }]],
      },
      disable_web_page_preview: true,
      link_preview_options: { is_disabled: true },
    },
  );
}

async function resumePendingGithubAfterConnect(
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
      reply = "still can't reach your github — try the connect link again?";
    }
  } catch (err) {
    console.error("Pending github resume failed:", err.message);
    reply = "linked — but something glitched with that github ask. say it again?";
  }

  if (!isUsableReply(reply)) {
    reply = "you're linked — want to say that github thing again?";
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
    started = await startGithubConnect(composioUserId);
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
      "couldn't start the github connection — try again in a bit";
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

  return "your github isn't linked yet — tap Connect below and i'll finish what you asked right after";
}

function looksLikeGdriveConnectAck(text) {
  return looksLikeCalendarConnectAck(text);
}

async function sendGdriveConnectLink(ctx, link) {
  await ctx.reply(
    "your google drive isn't linked yet — tap Connect below and i'll finish what you asked right after",
    {
      reply_markup: {
        inline_keyboard: [[{ text: "Connect Google Drive", url: link }]],
      },
      disable_web_page_preview: true,
      link_preview_options: { is_disabled: true },
    },
  );
}

async function resumePendingGdriveAfterConnect(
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
      reply = "still can't reach your drive — try the connect link again?";
    }
  } catch (err) {
    console.error("Pending drive resume failed:", err.message);
    reply = "linked — but something glitched with that drive ask. say it again?";
  }

  if (!isUsableReply(reply)) {
    reply = "you're linked — want to say that drive thing again?";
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
    started = await startGoogleDriveConnect(composioUserId);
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
      "couldn't start the drive connection — try again in a bit";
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

  return "your google drive isn't linked yet — tap Connect below and i'll finish what you asked right after";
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
    started = await startGoogleDriveConnect(composioUserId);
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
      "couldn't start the drive connection — try again in a bit";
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

async function sendEventReply(ctx, event, userMessage = "") {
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
    await saveConversation(chatId, userMessage, reply);
  } catch (err) {
    console.error("Mem0 save error:", err.message);
  }

  await sendBubbles(ctx, reply, userName);
  void maybeRollConversationSummary(chatId);
}

async function sendErrorReply(ctx, userMessage = "") {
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

async function handleUserMessage(ctx, userMessage) {
  const chatId = ctx.chat.id;
  // Composio accounts are per Telegram user (from.id), not per chat — same
  // identity /connect_calendar uses in commands.js.
  const composioUserId = ctx.from?.id != null ? String(ctx.from.id) : null;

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

  // Show typing ASAP so the wait feels shorter while we hit DB / LLM.
  try {
    await ctx.sendChatAction("typing");
  } catch {
    // optional
  }

  await saveMessage(chatId, "user", userMessage);

  const { recentMessages, summary: conversationSummary } =
    await loadConversationContext(chatId);
  const previousHistory = recentMessages.slice(0, -1);

  // Name resolve + Mem0 in parallel — both are network round-trips.
  const [userName, rawMemories] = await Promise.all([
    resolveAndMaybeSaveUserName(chatId, userMessage, previousHistory),
    fetchMemories(chatId, userMessage, null),
  ]);
  const memories = filterNameMemories(rawMemories, userName);

  let reply;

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
        reply = await getChatReplyWithTasks(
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
          reply.type === "tasks_needs_connect"
        ) {
          reply = await handleTasksNeedsConnect(ctx, intent, {
            chatId,
            composioUserId,
            previousHistory,
            memories,
            conversationSummary,
            userName,
          });
        }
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
    let decision = await decideMessage(
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
      composioUserId,
    );

    if (decision.type === "tasks_needs_connect") {
      reply = await handleTasksNeedsConnect(
        ctx,
        decision.pendingMessage || userMessage,
        {
          chatId,
          composioUserId,
          previousHistory,
          memories,
          conversationSummary,
          userName,
        },
      );
    } else if (decision.type === "docs_needs_connect") {
      reply = await handleDocsNeedsConnect(
        ctx,
        decision.pendingMessage || userMessage,
        {
          chatId,
          composioUserId,
          previousHistory,
          memories,
          conversationSummary,
          userName,
        },
      );
    } else if (decision.type === "drive_needs_connect") {
      reply = await handleDriveNeedsConnect(
        ctx,
        decision.pendingMessage || userMessage,
        {
          chatId,
          composioUserId,
          previousHistory,
          memories,
          conversationSummary,
          userName,
        },
      );
    } else if (decision.type === "github_needs_connect") {
      reply = await handleGithubNeedsConnect(
        ctx,
        decision.pendingMessage || userMessage,
        {
          chatId,
          composioUserId,
          previousHistory,
          memories,
          conversationSummary,
          userName,
        },
      );
    } else if (decision.type === "gdrive_needs_connect") {
      reply = await handleGdriveNeedsConnect(
        ctx,
        decision.pendingMessage || userMessage,
        {
          chatId,
          composioUserId,
          previousHistory,
          memories,
          conversationSummary,
          userName,
        },
      );
    } else if (decision.type === "calendar_needs_connect") {
      reply = await handleCalendarNeedsConnect(
        ctx,
        decision.pendingMessage || userMessage,
        {
          chatId,
          composioUserId,
          previousHistory,
          memories,
          conversationSummary,
          userName,
        },
      );
    } else if (decision.type === "multi") {
      reply = await fulfillMultiDecision(
        chatId,
        decision.actions,
        userMessage,
        previousHistory,
        memories,
        conversationSummary,
        userName,
        chatId,
      );
    } else {
      reply = await fulfillRoutedDecision(
        chatId,
        decision,
        userMessage,
        previousHistory,
        memories,
        { conversationSummary, userName },
      );
    }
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
    await saveConversation(chatId, userMessage, reply);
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
}

function enqueueDebouncedMessage(ctx, text) {
  const userId = ctx.from?.id;
  if (!userId) return;

  let entry = messageBuffers.get(userId);
  if (entry) {
    clearTimeout(entry.timer);
    entry.messages.push(text);
    entry.ctx = ctx;
  } else {
    entry = { messages: [text], timer: null, ctx };
    messageBuffers.set(userId, entry);
  }

  entry.timer = setTimeout(() => {
    void flushDebouncedMessages(userId);
  }, DEBOUNCE_MS);
}

async function flushDebouncedMessages(userId) {
  const entry = messageBuffers.get(userId);
  if (!entry) return;

  messageBuffers.delete(userId);

  const messageCount = entry.messages.length;
  const combined = entry.messages.join("\n");
  const ctx = entry.ctx;

  if (messageCount > 1) {
    track("messages_debounced", ctx.chat.id, { count: messageCount });
  }

  try {
    await handleUserMessage(ctx, combined);
  } catch (err) {
    console.error("Error:", err.message, err.cause?.message || "");
    track("error_occurred", ctx.chat.id, {
      where: "handle_message",
      message: err.message,
    });
    await sendErrorReply(ctx, combined);
  }
}

async function sendMediaEventReply(ctx, event) {
  try {
    await sendEventReply(ctx, event);
  } catch (err) {
    console.error("Error:", err.message, err.cause?.message || "");
    await sendErrorReply(ctx);
  }
}

registerCommands(
  bot,
  sendEventReply,
  sendErrorReply,
  async (ctx, started) => {
    const chatId = ctx.chat.id;
    const composioUserId = ctx.from?.id != null ? String(ctx.from.id) : null;
    if (!composioUserId) return;

    const { recentMessages, summary: conversationSummary } =
      await loadConversationContext(chatId);
    const userName = await getUserName(chatId);
    const memories = await fetchMemories(chatId, "calendar", userName);

    await resumePendingCalendarAfterConnect(ctx, started, {
      chatId,
      composioUserId,
      previousHistory: recentMessages,
      memories,
      conversationSummary,
      userName,
    });
  },
  async (ctx, started) => {
    const chatId = ctx.chat.id;
    const composioUserId = ctx.from?.id != null ? String(ctx.from.id) : null;
    if (!composioUserId) return;

    const { recentMessages, summary: conversationSummary } =
      await loadConversationContext(chatId);
    const userName = await getUserName(chatId);
    const memories = await fetchMemories(chatId, "tasks", userName);

    await resumePendingTasksAfterConnect(ctx, started, {
      chatId,
      composioUserId,
      previousHistory: recentMessages,
      memories,
      conversationSummary,
      userName,
    });
  },
  async (ctx, started) => {
    const chatId = ctx.chat.id;
    const composioUserId = ctx.from?.id != null ? String(ctx.from.id) : null;
    if (!composioUserId) return;

    const { recentMessages, summary: conversationSummary } =
      await loadConversationContext(chatId);
    const userName = await getUserName(chatId);
    const memories = await fetchMemories(chatId, "docs", userName);

    await resumePendingDocsAfterConnect(ctx, started, {
      chatId,
      composioUserId,
      previousHistory: recentMessages,
      memories,
      conversationSummary,
      userName,
    });
  },
  async (ctx, started) => {
    const chatId = ctx.chat.id;
    const composioUserId = ctx.from?.id != null ? String(ctx.from.id) : null;
    if (!composioUserId) return;

    const { recentMessages, summary: conversationSummary } =
      await loadConversationContext(chatId);
    const userName = await getUserName(chatId);
    const memories = await fetchMemories(chatId, "github", userName);

    await resumePendingGithubAfterConnect(ctx, started, {
      chatId,
      composioUserId,
      previousHistory: recentMessages,
      memories,
      conversationSummary,
      userName,
    });
  },
  async (ctx, started) => {
    const chatId = ctx.chat.id;
    const composioUserId = ctx.from?.id != null ? String(ctx.from.id) : null;
    if (!composioUserId) return;

    const { recentMessages, summary: conversationSummary } =
      await loadConversationContext(chatId);
    const userName = await getUserName(chatId);
    const memories = await fetchMemories(chatId, "drive", userName);

    await resumePendingGdriveAfterConnect(ctx, started, {
      chatId,
      composioUserId,
      previousHistory: recentMessages,
      memories,
      conversationSummary,
      userName,
    });
  },
);

bot.on(["voice", "audio"], async (ctx) => {
  await sendMediaEventReply(ctx, { type: "voice_unsupported" });
});

bot.on("photo", async (ctx) => {
  await sendMediaEventReply(ctx, { type: "photo_unsupported" });
});

bot.on("video", async (ctx) => {
  await sendMediaEventReply(ctx, { type: "video_unsupported" });
});

bot.on("animation", async (ctx) => {
  await sendMediaEventReply(ctx, { type: "video_unsupported" });
});

bot.on("document", async (ctx) => {
  await sendMediaEventReply(ctx, { type: "file_unsupported" });
});

bot.on("sticker", async (ctx) => {
  const emoji = ctx.message.sticker?.emoji || "sticker";
  enqueueDebouncedMessage(ctx, emoji);
});

bot.start(async (ctx) => {
  const chatId = ctx.chat.id;

  try {
    const isNew = await ensureUser(
      chatId,
      ctx.from.first_name,
      ctx.from.username,
    );
    if (isNew) track("user_first_seen", chatId);
    const name = await getUserName(chatId);

    await sendEventReply(
      ctx,
      isNew ? { type: "welcome_new", name } : { type: "welcome_return", name },
      "/start",
    );
  } catch (err) {
    console.error("Error:", err.message, err.cause?.message || "");
    await sendErrorReply(ctx, "/start");
  }
});

bot.on("text", async (ctx) => {
  enqueueDebouncedMessage(ctx, ctx.message.text);
});

const app = express();

app.get("/", (req, res) => {
  res.send("Elio is running!");
});

app.use(bot.webhookCallback(WEBHOOK_PATH));

const server = app.listen(PORT, async () => {
  const webhookUrl = `${WEBHOOK_URL}${WEBHOOK_PATH}`;
  await bot.telegram.setWebhook(webhookUrl);
  await registerBotMenu(bot);
  console.log(`Elio running on port ${PORT}`);
  console.log(`Webhook: ${webhookUrl}`);
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use`);
  } else {
    console.error(err.message);
  }
  process.exit(1);
});

// Flush pending analytics before the process exits (e.g. Ctrl+C) so events
// aren't lost when the bot restarts.
async function gracefulShutdown() {
  await shutdownAnalytics();
  process.exit(0);
}

process.once("SIGINT", gracefulShutdown);
process.once("SIGTERM", gracefulShutdown);
