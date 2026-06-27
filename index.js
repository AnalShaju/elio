import express from "express";
import { Telegraf } from "telegraf";
import dotenv from "dotenv";
import { getChatReply } from "./sarvam.js";
import { ensureUser, getRecentMessages, saveMessage } from "./supabase.js";

dotenv.config();

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const WEBHOOK_URL = process.env.WEBHOOK_URL?.replace(/\/$/, "");
const PORT = 3001;
const WEBHOOK_PATH = "/webhook";
const MAX_HISTORY = 20;

if (!BOT_TOKEN || !WEBHOOK_URL) {
  console.error("Missing TELEGRAM_BOT_TOKEN or WEBHOOK_URL in .env");
  process.exit(1);
}

if (!process.env.SARVAM_API_KEY) {
  console.error("Missing SARVAM_API_KEY in .env");
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getTypingDelay(text) {
  return Math.min(2500, Math.max(600, text.length * 45));
}

async function sendBubbles(ctx, reply) {
  const bubbles = reply.split("|").map((b) => b.trim()).filter(Boolean);

  for (let i = 0; i < bubbles.length; i++) {
    await ctx.sendChatAction("typing");
    await sleep(getTypingDelay(bubbles[i]));
    await ctx.reply(bubbles[i]);
    if (i < bubbles.length - 1) await sleep(300);
  }
}

bot.on("voice", async (ctx) => {
  await ctx.reply("Voice support coming soon 🎤");
});

bot.on("text", async (ctx) => {
  const chatId = ctx.chat.id;
  const userMessage = ctx.message.text;

  try {
    await ensureUser(
      chatId,
      ctx.from.first_name,
      ctx.from.username
    );

    await saveMessage(chatId, "user", userMessage);

    const history = await getRecentMessages(chatId, MAX_HISTORY);
    const previousHistory = history.slice(0, -1);
    const reply = await getChatReply(userMessage, previousHistory);

    await saveMessage(chatId, "assistant", reply);

    await sendBubbles(ctx, reply);
  } catch (err) {
    console.error("Error:", err.message);
    await ctx.reply("oops brain froze 😅 try again in a sec?");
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
  console.error(err.code === "EADDRINUSE" ? `Port ${PORT} is already in use` : err.message);
  process.exit(1);
});
