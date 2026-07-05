import express from "express";
import { Telegraf } from "telegraf";
import dotenv from "dotenv";
import { composeReply, decideMessage, getChatReply, isUsableReply, splitIntoBubbles } from "./llm.js";
import { replyWithSearch } from "./search.js";
// Mem0 disabled while testing — uncomment before launch.
// import {
//   isMemoryEnabled,
//   retrieveMemory,
//   saveConversation,
// } from "./memory.js";
import { registerBotMenu, registerCommands } from "./commands.js";
import {
  askForTimezone,
  assistantAskedForTimezone,
  continuePendingReminder,
  continuePendingTimezone,
  findReminderInHistory,
  hasPendingReminder,
  hasPendingTimezone,
  looksLikePlaceAnswer,
  parseReminderRequest,
  replyAsksForTimezone,
  resumePendingTimezone,
  startReminder,
  startReminderScheduler,
  formatReminderTime,
} from "./scheduler.js";
import {
  ensureUser,
  getLastPendingReminder,
  getPendingReminders,
  getRecentMessages,
  getUserName,
  getUserTimezone,
  saveMessage,
  saveReminder,
  updateLastPendingReminder,
  updateUserTimezone,
} from "./supabase.js";

dotenv.config();

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const WEBHOOK_URL = process.env.WEBHOOK_URL?.replace(/\/$/, "");
const PORT = 3001;
const WEBHOOK_PATH = "/webhook";
const MAX_HISTORY = 20;

if (!BOT_TOKEN || !WEBHOOK_URL || !process.env.OPENROUTER_API_KEY) {
  console.error(
    "Missing TELEGRAM_BOT_TOKEN, WEBHOOK_URL, or OPENROUTER_API_KEY in .env",
  );
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getTypingDelay(text) {
  return Math.min(2500, Math.max(600, text.length * 45));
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

function coerceReminderDecision(decision, userMessage) {
  if (decision.type === "reminder") return decision;
  if (decision.type !== "chat" && decision.type !== "ask") return decision;

  const parsed = parseReminderRequest(userMessage);
  if (!parsed) return decision;

  console.log("Reminder recovered from user text:", parsed.title, parsed.timePhrase);
  return {
    type: "reminder",
    title: parsed.title,
    time_phrase: parsed.timePhrase,
  };
}

async function tryApplyReminderCorrection(chatId, userMessage) {
  const last = await getLastPendingReminder(chatId);
  if (!last) return null;

  if (new Date(last.remind_at).getTime() <= Date.now()) return null;

  const newTitle = inferCorrectedTitle(userMessage, last.title);
  if (!newTitle || newTitle === last.title) return null;

  return updateLastPendingReminder(chatId, newTitle);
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
) {
  const pending = await getPendingReminders(chatId);
  const timezone = (await getUserTimezone(chatId)) || "UTC";

  if (pending.length === 0) {
    return composeReply(
      { type: "reminder_status_empty" },
      userMessage,
      previousHistory,
      memories,
    );
  }

  const items = pending.map((row) => ({
    title: row.title,
    when: formatReminderTime(row.remind_at, timezone),
  }));

  return composeReply(
    { type: "reminder_status", items },
    userMessage,
    previousHistory,
    memories,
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
    if (i < messages.length - 1) await sleep(300);
  }
}

async function sendBubbles(ctx, reply) {
  const bubbles = splitIntoBubbles(reply);
  if (bubbles.length === 0) return;
  await sendSequence(ctx, bubbles);
}

function getMemories() {
  // Mem0 disabled while testing — uncomment before launch.
  return [];
}

async function sendEventReply(ctx, event, userMessage = "") {
  const chatId = ctx.chat.id;
  await ensureUser(chatId, ctx.from.first_name, ctx.from.username);

  if (userMessage) {
    await saveMessage(chatId, "user", userMessage);
  }

  const history = await getRecentMessages(chatId, MAX_HISTORY);
  const reply = await composeReply(
    event,
    userMessage,
    history.slice(0, -1),
    getMemories(),
  );

  await saveMessage(chatId, "assistant", reply);
  await sendBubbles(ctx, reply);
}

async function sendErrorReply(ctx, userMessage = "") {
  try {
    const chatId = ctx.chat.id;
    const history = await getRecentMessages(chatId, MAX_HISTORY);
    const reply = await composeReply(
      { type: "error_generic" },
      userMessage,
      history.slice(0, -1),
      getMemories(),
    );
    await sendBubbles(ctx, reply);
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

  await ensureUser(chatId, ctx.from.first_name, ctx.from.username);

  await saveMessage(chatId, "user", userMessage);

  const history = await getRecentMessages(chatId, MAX_HISTORY);
  const previousHistory = history.slice(0, -1);
  const memories = getMemories();

  let reply;

  if (isNameQuestion(userMessage)) {
    const name = await getUserName(chatId);
    reply = await composeReply(
      name ? { type: "name_known", name } : { type: "name_unknown" },
      userMessage,
      previousHistory,
      memories,
    );
  } else if (
    hasPendingTimezone(chatId) ||
    (!(await getUserTimezone(chatId)) &&
      looksLikePlaceAnswer(userMessage) &&
      assistantAskedForTimezone(previousHistory) &&
      findReminderInHistory(previousHistory))
  ) {
    if (!hasPendingTimezone(chatId)) {
      const recovered = findReminderInHistory(previousHistory);
      console.log("Recovered pending reminder from history:", recovered.title);
      resumePendingTimezone(chatId, recovered.title, recovered.timePhrase);
    }

    const result = continuePendingTimezone(chatId, userMessage);

    if (result?.timezone) {
      await updateUserTimezone(chatId, result.timezone);
      console.log("Timezone saved:", result.timezone);
    }

    if (result?.remind_at) {
      await saveReminder(chatId, result.title, result.remind_at);
      console.log("Reminder saved:", result.title, "at", result.remind_at);
    }

    reply = await composeReply(
      result?.event || { type: "pending_timezone_retry" },
      userMessage,
      previousHistory,
      memories,
    );
  } else if (hasPendingReminder(chatId)) {
    const timezone = await getUserTimezone(chatId);
    const result = continuePendingReminder(chatId, userMessage, timezone);

    if (result?.remind_at) {
      await saveReminder(chatId, result.title, result.remind_at);
      console.log("Reminder saved:", result.title, "at", result.remind_at);
    }

    reply = await composeReply(
      result?.event || { type: "pending_reminder_retry" },
      userMessage,
      previousHistory,
      memories,
    );
  } else if (isReminderStatusQuestion(userMessage)) {
    reply = await buildReminderStatusReply(
      chatId,
      userMessage,
      previousHistory,
      memories,
    );
  } else {
    // Mem0 disabled while testing — uncomment before launch.
    // if (isMemoryEnabled()) {
    //   try {
    //     memories = await retrieveMemory(chatId, userMessage);
    //   } catch (err) {
    //     console.error("Mem0 retrieve error:", err.message);
    //   }
    // }

    let decision = coerceReminderDecision(
      await decideMessage(userMessage, previousHistory, memories),
      userMessage,
    );

    if (decision.type === "ask") {
      reply = decision.reply;
    } else if (decision.type === "reminder") {
      if (decision.invalid) {
        reply = await composeReply(
          { type: "reminder_parse_failed" },
          userMessage,
          previousHistory,
          memories,
        );
      } else {
        const timezone = await getUserTimezone(chatId);

        if (!timezone) {
          const event = askForTimezone(
            chatId,
            decision.title,
            decision.time_phrase,
          );
          reply = await composeReply(
            event,
            userMessage,
            previousHistory,
            memories,
          );
        } else {
          const result = startReminder(
            chatId,
            decision.title,
            decision.time_phrase,
            timezone,
          );

          if (result.remind_at) {
            await saveReminder(chatId, result.title, result.remind_at);
            console.log("Reminder saved:", result.title, "at", result.remind_at);
          }

          reply = await composeReply(
            result.event,
            userMessage,
            previousHistory,
            memories,
          );
        }
      }
    } else if (decision.type === "reminder_update") {
      const updated = await updateLastPendingReminder(chatId, decision.title);

      if (updated) {
        console.log(
          "Reminder updated:",
          updated.previousTitle,
          "->",
          updated.title,
        );
      } else {
        console.log("Reminder update skipped — no pending reminder");
      }

      reply = decision.reply;
    } else if (decision.type === "search") {
      reply = await replyWithSearch(
        userMessage,
        previousHistory,
        memories,
        decision.query,
      );
    } else {
      reply = decision.reply;

      const timezone = await getUserTimezone(chatId);
      if (!timezone && replyAsksForTimezone(reply)) {
        const pending = parseReminderRequest(userMessage);
        if (pending) {
          askForTimezone(chatId, pending.title, pending.timePhrase);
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
    }

    // Mem0 disabled while testing — uncomment before launch.
    // if (isMemoryEnabled()) {
    //   try {
    //     await saveConversation(chatId, userMessage, reply);
    //   } catch (err) {
    //     console.error("Mem0 save error:", err.message);
    //   }
    // }
  }

  if (!isUsableReply(reply)) {
    try {
      reply = await getChatReply(userMessage, previousHistory, memories);
    } catch (err) {
      console.error("Chat fallback failed:", err.message);
      reply = "hey — something glitched on my end. try again?";
    }
  }

  try {
    await saveMessage(chatId, "assistant", reply);
  } catch (err) {
    console.error("Supabase save failed:", err.message);
  }
  await sendBubbles(ctx, reply);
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

  try {
    await handleUserMessage(ctx, emoji);
  } catch (err) {
    console.error("Error:", err.message, err.cause?.message || "");
    await sendErrorReply(ctx, emoji);
  }
});

bot.start(async (ctx) => {
  const chatId = ctx.chat.id;

  try {
    const isNew = await ensureUser(
      chatId,
      ctx.from.first_name,
      ctx.from.username,
    );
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
  try {
    await handleUserMessage(ctx, ctx.message.text);
  } catch (err) {
    console.error("Error:", err.message, err.cause?.message || "");
    await sendErrorReply(ctx, ctx.message.text);
  }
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
