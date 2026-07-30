import express from "express";
import { Telegraf } from "telegraf";
import dotenv from "dotenv";
import { track, shutdownAnalytics } from "./lib/posthog.js";
import { registerBotMenu, registerCommands } from "./commands.js";
import { loadConversationContext } from "./context.js";
import { getLLMProvider } from "./lib/llm/index.js";
import {
  fetchMemories,
  handleTextTurn,
  resumePendingCalendarAfterConnect,
  resumePendingDocsAfterConnect,
  resumePendingGdriveAfterConnect,
  resumePendingGithubAfterConnect,
  resumePendingTasksAfterConnect,
  sendErrorReply,
  sendEventReply,
} from "./lib/conversationManager.js";
import { ensureUser, getUserName } from "./supabase.js";

dotenv.config();

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const WEBHOOK_URL = process.env.WEBHOOK_URL?.replace(/\/$/, "");
const PORT = 3001;
const WEBHOOK_PATH = "/webhook";
const DEBOUNCE_MS = 120;

const messageBuffers = new Map();

if (!BOT_TOKEN || !WEBHOOK_URL || !getLLMProvider().isConfigured()) {
  console.error(
    "Missing TELEGRAM_BOT_TOKEN, WEBHOOK_URL, or LLM provider config in .env",
  );
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);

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
    await handleTextTurn(ctx, combined);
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

async function loadResumeContext(chatId, query) {
  const { recentMessages, summary: conversationSummary } =
    await loadConversationContext(chatId);
  const userName = await getUserName(chatId);
  const memories = await fetchMemories(chatId, query, userName);
  return {
    previousHistory: recentMessages,
    memories,
    conversationSummary,
    userName,
  };
}

registerCommands(
  bot,
  sendEventReply,
  sendErrorReply,
  async (ctx, started) => {
    const chatId = ctx.chat.id;
    const composioUserId = ctx.from?.id != null ? String(ctx.from.id) : null;
    if (!composioUserId) return;
    const base = await loadResumeContext(chatId, "calendar");
    await resumePendingCalendarAfterConnect(ctx, started, {
      chatId,
      composioUserId,
      ...base,
    });
  },
  async (ctx, started) => {
    const chatId = ctx.chat.id;
    const composioUserId = ctx.from?.id != null ? String(ctx.from.id) : null;
    if (!composioUserId) return;
    const base = await loadResumeContext(chatId, "tasks");
    await resumePendingTasksAfterConnect(ctx, started, {
      chatId,
      composioUserId,
      ...base,
    });
  },
  async (ctx, started) => {
    const chatId = ctx.chat.id;
    const composioUserId = ctx.from?.id != null ? String(ctx.from.id) : null;
    if (!composioUserId) return;
    const base = await loadResumeContext(chatId, "docs");
    await resumePendingDocsAfterConnect(ctx, started, {
      chatId,
      composioUserId,
      ...base,
    });
  },
  async (ctx, started) => {
    const chatId = ctx.chat.id;
    const composioUserId = ctx.from?.id != null ? String(ctx.from.id) : null;
    if (!composioUserId) return;
    const base = await loadResumeContext(chatId, "github");
    await resumePendingGithubAfterConnect(ctx, started, {
      chatId,
      composioUserId,
      ...base,
    });
  },
  async (ctx, started) => {
    const chatId = ctx.chat.id;
    const composioUserId = ctx.from?.id != null ? String(ctx.from.id) : null;
    if (!composioUserId) return;
    const base = await loadResumeContext(chatId, "drive");
    await resumePendingGdriveAfterConnect(ctx, started, {
      chatId,
      composioUserId,
      ...base,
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

async function gracefulShutdown() {
  await shutdownAnalytics();
  process.exit(0);
}

process.once("SIGINT", gracefulShutdown);
process.once("SIGTERM", gracefulShutdown);
