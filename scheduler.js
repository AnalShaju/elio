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

async function checkDueReminders() {
  const now = new Date().toISOString();

  const { data, error } = await supabase
    .from("reminders")
    .select("id, chat_id, title, remind_at")
    .eq("completed", false)
    .lte("remind_at", now);

  if (error) {
    console.error("Scheduler error:", error.message);
    return;
  }

  if (!data || data.length === 0) return;

  for (const reminder of data) {
    try {
      const text = `⏰ reminder\n${reminder.title} 😊`;
      await bot.telegram.sendMessage(reminder.chat_id, text);
      await markReminderCompleted(reminder.id);
      console.log("Reminder sent:", reminder.title);
    } catch (err) {
      console.error("Failed to send reminder:", reminder.id, err.message);
    }
  }
}

cron.schedule("* * * * *", () => {
  checkDueReminders().catch((err) => {
    console.error("Scheduler error:", err.message);
  });
});

console.log("Reminder scheduler running (checks every minute)");
