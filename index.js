import express from "express";
import { Telegraf } from "telegraf";
import dotenv from "dotenv";
import { track, shutdownAnalytics } from "./lib/services/posthog.js";
import { registerBotMenu, registerCommands } from "./commands.js";
import { loadConversationContext } from "./lib/core/context.js";
import { getLLMProvider } from "./lib/llm/index.js";
import {
  fetchMemories,
  handleTextTurn,
  resumePendingCalendarAfterConnect,
  resumePendingDocsAfterConnect,
  resumePendingGdriveAfterConnect,
  resumePendingGithubAfterConnect,
  resumePendingGmailAfterConnect,
  resumePendingTasksAfterConnect,
  sendErrorReply,
  sendEventReply,
} from "./lib/core/conversationManager.js";
import { startChatActionPulse } from "./lib/core/chatActions.js";
import {
  downloadTelegramFile,
  getWhisperModel,
  isVoiceTranscriptionConfigured,
  resolveWhisperLanguage,
  transcribeAudioBuffer,
} from "./lib/services/voiceTranscribe.js";
import { ensureUser, getUserName } from "./lib/services/supabase.js";
import {
  ensureComposioTriggerWebhook,
  parseWatchRepoArg,
  rerunFailedJobsForAlert,
  setCiAlertSender,
} from "./lib/integrations/ciWatch.js";
import { handleComposioTriggerWebhook } from "./lib/integrations/composioTriggerWebhook.js";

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
  async (ctx, started) => {
    const chatId = ctx.chat.id;
    const composioUserId = ctx.from?.id != null ? String(ctx.from.id) : null;
    if (!composioUserId) return;
    const base = await loadResumeContext(chatId, "gmail");
    await resumePendingGmailAfterConnect(ctx, started, {
      chatId,
      composioUserId,
      ...base,
    });
  },
);

/**
 * Voice/audio → Groq Whisper text → same path as typed messages.
 * Reply stays text-only (no TTS).
 */
bot.on(["voice", "audio"], async (ctx) => {
  const chatId = ctx.chat?.id;
  const voice = ctx.message?.voice;
  const audio = ctx.message?.audio;
  const file = voice || audio;

  if (!file?.file_id) {
    try {
      await ctx.reply(
        "couldn't process that voice note — try sending it again?",
      );
    } catch {
      // ignore send failures
    }
    return;
  }

  if (!isVoiceTranscriptionConfigured()) {
    console.error("Voice note received but GROQ_API_KEY is missing");
    try {
      await ctx.reply(
        "couldn't hear that just now — try the voice note again in a sec?",
      );
    } catch {
      // ignore
    }
    return;
  }

  // Keep "typing…" visible while downloading + Whisper STT (expires ~5s otherwise).
  const stopTyping = startChatActionPulse(ctx, "typing", 4000);

  try {
    const buffer = await downloadTelegramFile(ctx.telegram, file.file_id);
    const filename = voice
      ? "voice.ogg"
      : audio?.file_name || "audio.ogg";
    const mimeType = voice
      ? "audio/ogg"
      : audio?.mime_type || "audio/mpeg";

    // Per-user language from Telegram app settings (en/hi/ml/es/…); else auto.
    const whisperLang = resolveWhisperLanguage({
      telegramLanguageCode: ctx.from?.language_code,
    });

    const transcript = await transcribeAudioBuffer(buffer, {
      filename,
      mimeType,
      language: whisperLang,
    });

    console.log(
      "Voice transcribed:",
      JSON.stringify({
        model: getWhisperModel(),
        language: whisperLang || "auto",
        telegramLanguage: ctx.from?.language_code || null,
        chars: transcript.length,
        preview: transcript.slice(0, 80),
      }),
    );

    track("voice_transcribed", chatId, {
      chars: transcript.length,
      kind: voice ? "voice" : "audio",
      language: whisperLang || "auto",
      telegramLanguage: ctx.from?.language_code || null,
      model: getWhisperModel(),
    });

    // Same debounce + handleTextTurn path as typed text (typing continues there).
    enqueueDebouncedMessage(ctx, transcript);
  } catch (err) {
    console.error("Voice transcription failed:", err.message);
    track("error_occurred", chatId, {
      where: "voice_transcribe",
      message: err.message,
    });

    const unsupported =
      /unsupported|invalid|format|codec|too large|empty audio/i.test(
        String(err.message || ""),
      );
    try {
      await ctx.reply(
        unsupported
          ? "couldn't process that voice message — try another note or type it?"
          : "couldn't catch that voice note — try again in a sec?",
      );
    } catch {
      // ignore
    }
  } finally {
    stopTyping();
  }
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

// Inline "Rerun failed jobs" from proactive CI alerts.
bot.on("callback_query", async (ctx) => {
  const data = String(ctx.callbackQuery?.data || "");
  if (!data.startsWith("cir:")) {
    try {
      await ctx.answerCbQuery();
    } catch {
      // ignore
    }
    return;
  }

  try {
    await ctx.answerCbQuery("rerunning…");
  } catch {
    // ignore
  }

  const rest = data.slice(4);
  const lastColon = rest.lastIndexOf(":");
  if (lastColon < 0) {
    await ctx.reply("couldn't parse that rerun button");
    return;
  }
  const repoRef = rest.slice(0, lastColon);
  const runId = rest.slice(lastColon + 1);
  const parsed = parseWatchRepoArg(repoRef);
  const userId = ctx.from?.id != null ? String(ctx.from.id) : null;
  if (!parsed || !userId || !runId) {
    await ctx.reply("couldn't parse that rerun button");
    return;
  }

  try {
    await rerunFailedJobsForAlert(
      userId,
      parsed.owner,
      parsed.repo,
      runId,
    );
    await ctx.reply(
      `reran failed jobs on ${parsed.owner}/${parsed.repo} (run ${runId})`,
      {
        disable_web_page_preview: true,
        link_preview_options: { is_disabled: true },
      },
    );
  } catch (err) {
    console.error("CI rerun callback failed:", err.message);
    await ctx.reply("couldn't rerun those jobs — try asking me in chat?");
  }
});

setCiAlertSender(async (chatId, text, extra = {}) => {
  await bot.telegram.sendMessage(chatId, text, extra);
});

const app = express();

app.get("/", (req, res) => {
  res.send("Elio is running!");
});

// Composio trigger ingress — raw body required for signature verification.
app.post(
  "/composio/triggers",
  express.raw({ type: "*/*", limit: "2mb" }),
  handleComposioTriggerWebhook,
);

app.use(bot.webhookCallback(WEBHOOK_PATH));

const server = app.listen(PORT, async () => {
  const webhookUrl = `${WEBHOOK_URL}${WEBHOOK_PATH}`;
  await bot.telegram.setWebhook(webhookUrl);
  await registerBotMenu(bot);
  await ensureComposioTriggerWebhook(WEBHOOK_URL);
  console.log(`Elio running on port ${PORT}`);
  console.log(`Webhook: ${webhookUrl}`);
  console.log(`Composio triggers: ${WEBHOOK_URL}/composio/triggers`);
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
