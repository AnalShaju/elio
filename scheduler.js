import cron from "node-cron";
import { Telegraf } from "telegraf";
import dotenv from "dotenv";
import { markReminderCompleted, supabase } from "./supabase.js";

dotenv.config();

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

if (!BOT_TOKEN) {
  throw new Error("Missing TELEGRAM_BOT_TOKEN in .env");
}

const bot = new Telegraf(BOT_TOKEN);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let processing = false;

async function sendDueReminder(reminder) {
  const text = `⏰ reminder\n${reminder.title} 😊`;
  const sent = await bot.telegram.sendMessage(reminder.chat_id, text);

  if (!sent?.message_id) {
    throw new Error("Telegram did not confirm the message");
  }

  await markReminderCompleted(reminder.id);
  console.log("Reminder sent:", reminder.title);
}

async function checkDueReminders() {
  if (processing) return;
  processing = true;

  try {
    const now = new Date().toISOString();

    const { data, error } = await supabase
      .from("reminders")
      .select("id, chat_id, title, remind_at")
      .eq("completed", false)
      .lte("remind_at", now)
      .order("remind_at", { ascending: true });

    if (error) {
      console.error("Scheduler error:", error.message);
      return;
    }

    if (!data || data.length === 0) return;

    for (let i = 0; i < data.length; i++) {
      if (i > 0) {
        await sleep(400);
      }

      try {
        await sendDueReminder(data[i]);
      } catch (err) {
        console.error("Failed to send reminder:", data[i].id, err.message);
      }
    }
  } finally {
    processing = false;
  }
}

cron.schedule(
  "* * * * *",
  () => {
    checkDueReminders().catch((err) => {
      console.error("Scheduler error:", err.message);
    });
  },
  { noOverlap: true }
);

console.log("Reminder scheduler running (checks every minute)");
