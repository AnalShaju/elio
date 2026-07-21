import express from "express";
import { Telegraf } from "telegraf";
import dotenv from "dotenv";
import { track, shutdownAnalytics } from "./lib/posthog.js";
import { getCurrentCity, setCurrentCity } from "./lib/session.js";
import {
  composeReply,
  decideMessage,
  getChatReply,
  isUsableReply,
  splitIntoBubbles,
} from "./llm.js";
import {
  assistantAskedForSearchLocation,
  buildSearchQuery,
  findSearchRequestInHistory,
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
  askForTimezone,
  assistantAskedForTimezone,
  assistantAskedForTimeClarification,
  continuePendingReminder,
  continuePendingTimezone,
  clearPendingReminderState,
  findReminderInHistory,
  hasPendingReminder,
  hasPendingTimezone,
  inferTimeCorrectionPhrase,
  looksLikePlaceAnswer,
  looksLikeTimeClarificationAnswer,
  parseReminderRequest,
  replyAsksForTimezone,
  resolveReminderAt,
  resumePendingReminder,
  resumePendingTimezone,
  startReminder,
  startReminderScheduler,
  formatReminderTime,
} from "./scheduler.js";
import {
  ensureUser,
  cancelReminderById,
  findPendingByTitle,
  getLastPendingReminder,
  getPendingReminders,
  getUserName,
  getUserLastSeen,
  getUserTimezone,
  saveMessage,
  saveReminder,
  updateLastPendingReminder,
  updatePendingReminderTime,
  updateUserName,
  updateUserTimezone,
} from "./supabase.js";

dotenv.config();

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const WEBHOOK_URL = process.env.WEBHOOK_URL?.replace(/\/$/, "");
const PORT = 3001;
const WEBHOOK_PATH = "/webhook";
const DEBOUNCE_MS = 300;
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
  if (/\b(remind|when|what|why|how|tomorrow|today|weather)\b/i.test(t)) {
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

const CORRECTION_HINT =
  /\b(not|actually|instead|change|meant|wrong|wait|correction)\b/i;

function inferCorrectedTitle(userMessage, previousTitle) {
  const msg = userMessage.trim().toLowerCase();
  if (!CORRECTION_HINT.test(msg)) return null;

  const prev = previousTitle.trim().toLowerCase();
  const stop = new Set([
    "not",
    "actually",
    "instead",
    "change",
    "meant",
    "wrong",
    "wait",
    "correction",
    "the",
    "a",
    "to",
    "at",
    "no",
    "sorry",
    "its",
    "it's",
    "is",
  ]);

  const userTokens = msg
    .replace(/[^\w\s']/g, " ")
    .split(/\s+/)
    .filter((t) => t && !stop.has(t));

  const prevTokens = prev.split(/\s+/);
  const newTokens = userTokens.filter((t) => !prevTokens.includes(t));

  if (newTokens.length === 0) return null;

  for (let i = prevTokens.length - 1; i >= 0; i--) {
    const candidate = [...prevTokens.slice(0, i), ...newTokens].join(" ");
    if (candidate !== prev) return candidate;
  }

  return newTokens.join(" ");
}

// A chat bubble that looks like a reminder confirmation: "got it, i'll ping
// you at 6:20 pm on 20 jul", "i'll remind you at 5:03 am", etc. These are
// only allowed from the backend's reminder_saved event — the LLM should
// never invent them in a chat reply. If it does, drop that bubble so the
// user doesn't see a phantom confirmation for a reminder that was never
// actually saved to Supabase.
const PHANTOM_REMINDER_LINE =
  /\b(i(?:'ll| will)\s+(?:ping|remind)\s+you|got\s+(?:it|you|that)[,!.]*\s+i(?:'ll| will)\s+(?:ping|remind))\b/i;

// Gemini keeps addressing the user by name in almost every reply ("got it,
// Anal", "oh no, Anal, what happened") no matter what the prompt says. Real
// friends almost never do this. The prompt asks for restraint, but the model
// doesn't reliably obey, so we enforce it deterministically here: strip
// vocative name usages (comma-adjacent, or "Name," leading a bubble). We only
// touch comma-attached forms so we never mangle a real answer like
// "you're Anal" to "what's my name".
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

function stripPhantomReminderConfirmation(reply) {
  const text = String(reply || "");
  if (!text.trim()) return reply;

  const parts = text
    .split(/\s*\|\s*|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (parts.length <= 1) return reply;

  const kept = parts.filter((part) => !PHANTOM_REMINDER_LINE.test(part));

  if (kept.length === parts.length) return reply;

  if (kept.length === 0) {
    console.warn(
      "Dropped whole chat reply — was only phantom reminder text:",
      text,
    );
    return "";
  }

  console.warn(
    "Stripped phantom reminder confirmation from chat reply:",
    parts.filter((part) => PHANTOM_REMINDER_LINE.test(part)),
  );
  return kept.join(" | ");
}

function coerceReminderDecision(decision, userMessage) {
  if (
    decision.type === "reminder" ||
    decision.type === "reminder_cancel" ||
    decision.type === "multi"
  ) {
    return decision;
  }
  if (decision.type !== "chat" && decision.type !== "ask") return decision;
  if (userMessage.includes("\n")) return decision;

  const parsed = parseReminderRequest(userMessage);
  if (!parsed) return decision;

  console.log(
    "Reminder recovered from user text:",
    parsed.title,
    parsed.timePhrase,
  );
  return {
    type: "reminder",
    title: parsed.title,
    time_phrase: parsed.timePhrase,
  };
}

// User is answering "which city/country?" after a reminder — not starting a
// new request. "India", "Bangalore", etc. must go through the timezone
// continuation path so the reminder is actually saved, even when the user
// already has a timezone row in the DB from an earlier session.
function isTimezoneFollowUpAnswer(userMessage, previousHistory) {
  return (
    looksLikePlaceAnswer(userMessage) &&
    assistantAskedForTimezone(previousHistory) &&
    Boolean(findReminderInHistory(previousHistory))
  );
}

// User is answering "am or pm?" / "what time?" after a reminder. Must go
// through continuePendingReminder + saveReminder even when Railway lost the
// in-memory pendingTime Map (restart or another replica).
function isTimeClarificationFollowUpAnswer(userMessage, previousHistory) {
  return (
    looksLikeTimeClarificationAnswer(userMessage) &&
    assistantAskedForTimeClarification(previousHistory) &&
    Boolean(findReminderInHistory(previousHistory))
  );
}

// Returns true only if the DB insert actually succeeded. Callers use the
// return value to decide whether to keep the "reminder_saved" event or
// switch to "reminder_save_failed" — so the bot never says "all set" for a
// reminder that isn't really in the database.
async function persistReminderIfReady(chatId, result) {
  if (!result?.remind_at) return false;
  try {
    await saveReminder(chatId, result.title, result.remind_at);
    console.log("Reminder saved:", result.title, "at", result.remind_at);
    track("reminder_set", chatId, { title: result.title });
    return true;
  } catch (err) {
    console.error("Reminder save failed:", err.message);
    track("error_occurred", chatId, {
      where: "reminder_save",
      message: err.message,
    });
    return false;
  }
}

function formatPendingItems(pending, timezone) {
  return pending.map((row) => ({
    title: row.title,
    when: formatReminderTime(row.remind_at, timezone),
  }));
}

async function tryApplyReminderTimeCorrection(chatId, userMessage, history) {
  const last = await getLastPendingReminder(chatId);
  if (!last) return null;

  if (new Date(last.remind_at).getTime() <= Date.now()) return null;

  const timezone = await getUserTimezone(chatId);
  if (!timezone) return null;

  const phrase = inferTimeCorrectionPhrase(
    userMessage,
    history,
    last.remind_at,
    timezone,
  );
  if (!phrase) return null;

  const remindAt = resolveReminderAt(phrase, timezone);
  if (!remindAt) return null;

  if (new Date(remindAt).getTime() === new Date(last.remind_at).getTime()) {
    return null;
  }

  return updatePendingReminderTime(last.id, remindAt);
}

async function tryApplyReminderCorrection(chatId, userMessage) {
  const last = await getLastPendingReminder(chatId);
  if (!last) return null;

  if (new Date(last.remind_at).getTime() <= Date.now()) return null;

  const newTitle = inferCorrectedTitle(userMessage, last.title);
  if (!newTitle || newTitle === last.title) return null;

  return updateLastPendingReminder(chatId, newTitle);
}

// "cancel both / all / the reminders" — user wants every pending one gone.
function wantsCancelAll(text) {
  const t = String(text || "")
    .trim()
    .toLowerCase();
  return /\b(both|all|everything|every ?one|each of them|all of them|all reminders|the reminders|my reminders)\b/.test(
    t,
  );
}

// Returns the reminders to cancel. wantsAll flags a multi-cancel so the caller
// confirms from the actual DB result instead of trusting the LLM's reply text.
async function resolveCancelTargets(chatId, userMessage, titleHint) {
  const pending = await getPendingReminders(chatId);
  if (pending.length === 0) return { pending, targets: [], wantsAll: false };

  if (wantsCancelAll(userMessage)) {
    return { pending, targets: pending, wantsAll: true };
  }

  if (titleHint) {
    const match = await findPendingByTitle(chatId, titleHint);
    return { pending, targets: match ? [match] : [], wantsAll: false };
  }

  if (pending.length === 1) {
    return { pending, targets: [pending[0]], wantsAll: false };
  }

  return { pending, targets: [], wantsAll: false };
}

async function cancelPendingReminder(
  chatId,
  userMessage,
  previousHistory,
  memories,
  routedReply = null,
  titleHint = null,
  conversationSummary = null,
  userName = null,
) {
  clearPendingReminderState(chatId);

  const { pending, targets, wantsAll } = await resolveCancelTargets(
    chatId,
    userMessage,
    titleHint,
  );

  if (targets.length === 0) {
    if (pending.length > 1) {
      const timezone = (await getUserTimezone(chatId)) || "UTC";
      const items = formatPendingItems(pending, timezone);
      console.log(
        "Reminder cancel ambiguous — multiple active, no clear match",
      );
      return composeReply(
        { type: "reminder_cancel_ambiguous", items },
        userMessage,
        previousHistory,
        memories,
        conversationSummary,
        userName,
        chatId,
      );
    }

    console.log("Reminder cancel skipped — no matching active reminder");
    return composeReply(
      { type: "reminder_cancel_none" },
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    );
  }

  // Cancel every target and confirm from what the DB actually flipped, so the
  // reply can never claim a cancellation that didn't persist.
  const cancelled = [];
  try {
    for (const target of targets) {
      const row = await cancelReminderById(target.id);
      if (row) cancelled.push(row);
    }
  } catch (err) {
    // DB write failed — never tell the user it's cancelled when it isn't.
    console.error("Reminder cancel DB error:", err.message);
    track("error_occurred", chatId, {
      where: "reminder_cancel",
      message: err.message,
    });
    return composeReply(
      { type: "reminder_cancel_failed" },
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    );
  }

  if (cancelled.length === 0) {
    console.log("Reminder cancel skipped — rows already completed");
    return composeReply(
      { type: "reminder_cancel_none" },
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    );
  }

  console.log("Reminders cancelled:", cancelled.map((c) => c.title).join(", "));
  track("reminder_cancelled", chatId, {
    count: cancelled.length,
    titles: cancelled.map((c) => c.title),
  });

  // Multiple cancelled (or user asked for all): backend composes the reply from
  // the real result — do NOT trust routedReply, which may overstate what happened.
  if (cancelled.length > 1 || wantsAll) {
    return composeReply(
      {
        type: "reminder_cancelled_multi",
        titles: cancelled.map((c) => c.title),
      },
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    );
  }

  return (
    routedReply ||
    (await composeReply(
      { type: "reminder_cancelled", title: cancelled[0].title },
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    ))
  );
}

function joinReplies(parts) {
  return parts
    .filter((part) => isUsableReply(part))
    .map((part) => String(part).trim())
    .filter(Boolean)
    .join(" | ");
}

async function fulfillReminderDecision(
  chatId,
  decision,
  userMessage,
  previousHistory,
  memories,
  conversationSummary = null,
  userName = null,
) {
  if (decision.invalid) {
    return composeReply(
      { type: "reminder_parse_failed" },
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    );
  }

  const timezone = await getUserTimezone(chatId);

  if (!timezone) {
    const event = askForTimezone(chatId, decision.title, decision.time_phrase, [
      ...previousHistory,
      { role: "user", content: userMessage },
    ]);
    return composeReply(
      event,
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    );
  }

  const result = startReminder(
    chatId,
    decision.title,
    decision.time_phrase,
    timezone,
  );

  if (result.remind_at) {
    const ok = await persistReminderIfReady(chatId, result);
    if (!ok) result.event = { type: "reminder_save_failed" };
  } else if (result.event?.type === "reminder_saved") {
    result.event = { type: "reminder_save_failed" };
  }

  return composeReply(
    result.event,
    userMessage,
    previousHistory,
    memories,
    conversationSummary,
    userName,
    chatId,
  );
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
  { applyCorrection = false, conversationSummary = null, userName = null } = {},
) {
  if (decision.type === "ask") {
    return decision.reply;
  }

  if (decision.type === "reminder") {
    return fulfillReminderDecision(
      chatId,
      decision,
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    );
  }

  if (decision.type === "reminder_cancel") {
    // Route cancels through the DB-verified path so the confirmation only ever
    // reflects rows that were actually marked completed (fixes multi-intent
    // cancels that previously returned the LLM reply without touching the DB).
    return cancelPendingReminder(
      chatId,
      userMessage,
      previousHistory,
      memories,
      decision.reply,
      decision.title,
      conversationSummary,
      userName,
    );
  }

  if (decision.type === "reminder_update") {
    const timezone = await getUserTimezone(chatId);
    let updated = null;

    if (timezone && decision.time_phrase) {
      const last = await getLastPendingReminder(chatId);
      const remindAt = resolveReminderAt(decision.time_phrase, timezone);
      if (last && remindAt) {
        updated = await updatePendingReminderTime(last.id, remindAt);
      }
    }

    if (!updated) {
      updated = await updateLastPendingReminder(chatId, decision.title);
    }

    if (updated) {
      console.log("Reminder updated:", updated.title, "at", updated.remind_at);
      return decision.reply;
    }

    // Nothing actually changed in the DB (no pending reminder to update, or
    // the time phrase — e.g. "now" before the "now" fix, or something chrono
    // can't parse — never resolved). Never hand back the LLM's confirmation
    // text in that case; that's how "got it, pinging you now" got said while
    // the reminder silently stayed at its old time.
    console.log("Reminder update skipped — no pending reminder or unresolvable time");
    return composeReply(
      { type: "reminder_update_failed" },
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    );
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
    let reply = decision.reply;

    // The LLM sometimes fakes reminder confirmations inside a chat reply
    // ("got it, i'll ping you at 6:20 pm on 20 jul") even though no reminder
    // was ever saved. Backend is the only allowed source of reminder
    // confirmations. If the reply contains one, strip that bubble so the
    // user doesn't see a phantom "set" when nothing was actually scheduled.
    reply = stripPhantomReminderConfirmation(reply);

    if (applyCorrection) {
      if (replyAsksForTimezone(reply)) {
        const historyWithUser = [
          ...previousHistory,
          { role: "user", content: userMessage },
        ];
        const pending =
          parseReminderRequest(userMessage) ||
          findReminderInHistory(historyWithUser);
        if (pending) {
          askForTimezone(chatId, pending.title, pending.timePhrase, historyWithUser);
          console.log(
            "Registered timezone flow from chat routing:",
            pending.title,
          );
        }
      }

      const corrected = await tryApplyReminderCorrection(chatId, userMessage);
      if (corrected) {
        console.log(
          "Reminder corrected:",
          corrected.previousTitle,
          "->",
          corrected.title,
        );
      }

      const timeCorrected = await tryApplyReminderTimeCorrection(
        chatId,
        userMessage,
        [...previousHistory, { role: "user", content: userMessage }],
      );
      if (timeCorrected) {
        console.log(
          "Reminder time corrected:",
          timeCorrected.title,
          "at",
          timeCorrected.remind_at,
        );
      }
    }

    return reply;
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

function isReminderStatusQuestion(text) {
  const q = text.trim().toLowerCase();
  return (
    /\b(where|when|what time)\b.*\b(remind|reminder)\b/.test(q) ||
    /\b(remind|reminder)\b.*\b(when|time|where)\b/.test(q)
  );
}

async function buildReminderStatusReply(
  chatId,
  userMessage,
  previousHistory,
  memories,
  conversationSummary = null,
  userName = null,
) {
  const pending = await getPendingReminders(chatId);
  const timezone = (await getUserTimezone(chatId)) || "UTC";

  if (pending.length === 0) {
    return composeReply(
      { type: "reminder_status_empty" },
      userMessage,
      previousHistory,
      memories,
      conversationSummary,
      userName,
      chatId,
    );
  }

  const items = formatPendingItems(pending, timezone);

  return composeReply(
    { type: "reminder_status", items },
    userMessage,
    previousHistory,
    memories,
    conversationSummary,
    userName,
    chatId,
  );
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

async function sendBubbles(ctx, reply, userName = null) {
  const cleaned = stripOverusedName(reply, userName);
  const bubbles = splitIntoBubbles(cleaned);
  if (bubbles.length === 0) return;
  await sendSequence(ctx, bubbles);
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

  if (isNameQuestion(userMessage)) {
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
  } else {
    let decision = coerceReminderDecision(
      await decideMessage(
        userMessage,
        previousHistory,
        memories,
        conversationSummary,
        userName,
        chatId,
      ),
      userMessage,
    );

    // A new, self-contained reminder request ("remind me at 5pm to call mom")
    // always starts fresh, even if an older ambiguous morning/night or
    // city/timezone question is still sitting unanswered from earlier in the
    // conversation. Without this, the new request silently gets merged into
    // that stale pending state instead of being handled on its own — the
    // intended follow-up question never gets asked, and the reminder that
    // does get saved can end up with the wrong time or task.
    if (
      (hasPendingReminder(chatId) || hasPendingTimezone(chatId)) &&
      decision.type === "reminder" &&
      parseReminderRequest(userMessage) &&
      !isTimezoneFollowUpAnswer(userMessage, previousHistory)
    ) {
      console.log(
        "Fresh reminder request overrides stale pending state:",
        userMessage,
      );
      clearPendingReminderState(chatId);
    }

    if (decision.type === "reminder_cancel") {
      reply = await cancelPendingReminder(
        chatId,
        userMessage,
        previousHistory,
        memories,
        decision.reply,
        decision.title,
        conversationSummary,
        userName,
        chatId,
      );
    } else if (
      hasPendingTimezone(chatId) ||
      isTimezoneFollowUpAnswer(userMessage, previousHistory)
    ) {
      if (!hasPendingTimezone(chatId)) {
        const recovered = findReminderInHistory(previousHistory);
        console.log(
          "Recovered pending reminder from history:",
          recovered.title,
        );
        resumePendingTimezone(
          chatId,
          recovered.title,
          recovered.timePhrase,
          previousHistory,
        );
      }

      const result = continuePendingTimezone(chatId, userMessage);

      if (result?.timezone) {
        try {
          await updateUserTimezone(chatId, result.timezone);
          console.log("Timezone saved:", result.timezone);
        } catch (err) {
          console.error("Timezone save failed:", err.message);
          track("error_occurred", chatId, {
            where: "timezone_save",
            message: err.message,
          });
        }
      }

      if (result?.remind_at) {
        const ok = await persistReminderIfReady(chatId, result);
        if (!ok) result.event = { type: "reminder_save_failed" };
      } else if (
        result?.event?.type === "timezone_saved_reminder_set" ||
        result?.event?.type === "reminder_saved"
      ) {
        // Guard against a success-shaped event when remind_at is missing —
        // never let composeReply confirm a reminder that was not saved.
        result.event = { type: "reminder_save_failed" };
      }

      reply = await composeReply(
        result?.event || { type: "pending_timezone_retry" },
        userMessage,
        previousHistory,
        memories,
        conversationSummary,
        userName,
        chatId,
      );
    } else if (
      hasPendingReminder(chatId) ||
      isTimeClarificationFollowUpAnswer(userMessage, previousHistory)
    ) {
      if (!hasPendingReminder(chatId)) {
        const recovered = findReminderInHistory(previousHistory);
        console.log(
          "Recovered pending time clarification from history:",
          recovered.title,
          recovered.timePhrase,
        );
        resumePendingReminder(
          chatId,
          recovered.title,
          recovered.timePhrase,
          previousHistory,
        );
      }

      const timezone = await getUserTimezone(chatId);
      const result = continuePendingReminder(chatId, userMessage, timezone);

      if (result?.remind_at) {
        const ok = await persistReminderIfReady(chatId, result);
        if (!ok) result.event = { type: "reminder_save_failed" };
      } else if (result?.event?.type === "reminder_saved") {
        result.event = { type: "reminder_save_failed" };
      }

      reply = await composeReply(
        result?.event || { type: "pending_reminder_retry" },
        userMessage,
        previousHistory,
        memories,
        conversationSummary,
        userName,
        chatId,
      );
    } else if (isReminderStatusQuestion(userMessage)) {
      reply = await buildReminderStatusReply(
        chatId,
        userMessage,
        previousHistory,
        memories,
        conversationSummary,
        userName,
        chatId,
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
        { applyCorrection: true, conversationSummary, userName },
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

  await sendBubbles(ctx, reply, userName);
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

registerCommands(bot, sendEventReply, sendErrorReply);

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
  startReminderScheduler(bot);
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
