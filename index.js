import express from "express";
import { Telegraf } from "telegraf";
import dotenv from "dotenv";
import { getChatReply, parseReminder } from "./sarvam.js";
// Mem0 disabled while testing — uncomment before production.
// import { retrieveMemory, saveConversation } from "./memory.js";
import {
  ensureUser,
  getRecentMessages,
  getUserName,
  saveMessage,
  saveReminder,
} from "./supabase.js";
import "./scheduler.js";

dotenv.config();

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const WEBHOOK_URL = process.env.WEBHOOK_URL?.replace(/\/$/, "");
const PORT = 3001;
const WEBHOOK_PATH = "/webhook";
const MAX_HISTORY = 20;

if (!BOT_TOKEN || !WEBHOOK_URL || !process.env.SARVAM_API_KEY) {
  console.error(
    "Missing TELEGRAM_BOT_TOKEN, WEBHOOK_URL, or SARVAM_API_KEY in .env",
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

function formatNameReply(name) {
  if (!name) {
    return "I don't know your name yet.";
  }

  return Math.random() < 0.5 ? `your name is ${name} 😊` : `you're ${name}.`;
}

const VOICE_NOTE_BUBBLE =
  "oh and one thing! 🎧\ni work with text for now —\nvoice notes coming soon!";

const VOICE_REPLY = [
  "oops didn't catch that 😅",
  "i can't hear voice notes just yet",
  "type it out and i'm all ears! 🎧",
];

const PHOTO_REPLY = [
  "a photo! 📸",
  "can't see images just yet",
  "describe it to me though! 😊",
];

const VIDEO_REPLY = [
  "oh a video! 🎬",
  "can't watch those yet sadly",
  "tell me about it! 😄",
];

const FILE_REPLY = [
  "got a file!",
  "can't open those yet 😅",
  "just paste the text and i'll help! 📝",
];

const ERROR_REPLY = [
  "ugh my bad 😅",
  "something glitched on my end",
  "try again? i promise i'll behave 😄",
];

function buildWelcomeReply(name) {
  const parts = [
    "hey, i'm elio 👋",
    "your personal ai assistant, right here in telegram",
  ];

  if (name) {
    parts.push(`hey ${name}, good to meet you`);
  } else {
    parts.push("what should i call you?");
  }

  parts.push(VOICE_NOTE_BUBBLE);
  return parts.join(" | ");
}

async function sendSequence(ctx, messages) {
  for (let i = 0; i < messages.length; i++) {
    await ctx.sendChatAction("typing");
    await sleep(getTypingDelay(messages[i]));
    await ctx.reply(messages[i]);
    if (i < messages.length - 1) await sleep(300);
  }
}

async function sendBubbles(ctx, reply) {
  const bubbles = reply
    .split("|")
    .map((b) => b.trim())
    .filter(Boolean);
  await sendSequence(ctx, bubbles);
}

async function handleUserMessage(ctx, userMessage) {
  const chatId = ctx.chat.id;

  await ensureUser(chatId, ctx.from.first_name, ctx.from.username);

  await saveMessage(chatId, "user", userMessage);

  let reply;

  if (isNameQuestion(userMessage)) {
    const name = await getUserName(chatId);
    reply = formatNameReply(name);
  } else {
    const reminder = await parseReminder(userMessage);

    if (reminder?.title && reminder?.remind_at) {
      await saveReminder(chatId, reminder.title, reminder.remind_at);
      console.log("Reminder saved:", reminder.title, "at", reminder.remind_at);
      reply = `got it — i'll remind you to ${reminder.title}`;
    } else if (reminder?.invalid) {
      reply = "that time's already passed — when should i remind you?";
    } else {
      const history = await getRecentMessages(chatId, MAX_HISTORY);
      const previousHistory = history.slice(0, -1);

      let memories = [];
      // Mem0 disabled while testing — uncomment before production.
      // try {
      //   memories = await retrieveMemory(chatId, userMessage);
      // } catch (err) {
      //   console.error("Mem0 retrieve error:", err.message);
      // }

      reply = await getChatReply(userMessage, previousHistory, memories);

      // Mem0 disabled while testing — uncomment before production.
      // try {
      //   await saveConversation(chatId, userMessage, reply);
      // } catch (err) {
      //   console.error("Mem0 save error:", err.message);
      // }
    }
  }

  await saveMessage(chatId, "assistant", reply);
  await sendBubbles(ctx, reply);
}

async function sendFixedReply(ctx, messages) {
  try {
    await sendSequence(ctx, messages);
  } catch (err) {
    console.error("Error:", err.message);
    await sendSequence(ctx, ERROR_REPLY);
  }
}

bot.on(["voice", "audio"], async (ctx) => {
  await sendFixedReply(ctx, VOICE_REPLY);
});

bot.on("photo", async (ctx) => {
  await sendFixedReply(ctx, PHOTO_REPLY);
});

bot.on("video", async (ctx) => {
  await sendFixedReply(ctx, VIDEO_REPLY);
});

bot.on("animation", async (ctx) => {
  await sendFixedReply(ctx, VIDEO_REPLY);
});

bot.on("document", async (ctx) => {
  await sendFixedReply(ctx, FILE_REPLY);
});

bot.on("sticker", async (ctx) => {
  const emoji = ctx.message.sticker?.emoji || "sticker";

  try {
    await handleUserMessage(ctx, emoji);
  } catch (err) {
    console.error("Error:", err.message);
    await sendSequence(ctx, ERROR_REPLY);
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

    await saveMessage(chatId, "user", "/start");

    const name = await getUserName(chatId);

    let reply;
    if (isNew) {
      reply = buildWelcomeReply(name);
    } else if (name) {
      reply = `hey again, ${name} 👋`;
    } else {
      reply = "hey again 👋";
    }

    await saveMessage(chatId, "assistant", reply);
    await sendBubbles(ctx, reply);
  } catch (err) {
    console.error("Error:", err.message);
    await sendSequence(ctx, ERROR_REPLY);
  }
});

bot.on("text", async (ctx) => {
  try {
    await handleUserMessage(ctx, ctx.message.text);
  } catch (err) {
    console.error("Error:", err.message);
    await sendSequence(ctx, ERROR_REPLY);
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
