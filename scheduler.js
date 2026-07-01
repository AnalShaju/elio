import cron from "node-cron";
import { Telegraf } from "telegraf";
import dotenv from "dotenv";
import * as chrono from "chrono-node";
import cityTimezones from "city-timezones";
import { fromZonedTime, toZonedTime } from "date-fns-tz";
import { markReminderCompleted, supabase } from "./supabase.js";

dotenv.config();

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

if (!BOT_TOKEN) {
  throw new Error("Missing TELEGRAM_BOT_TOKEN in .env");
}

const bot = new Telegraf(BOT_TOKEN);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let processing = false;

// --- Reminder time parsing (chrono-node + date-fns-tz) ---

const DISAMBIGUATORS =
  /\b(morning|night|evening|am|pm|noon|midnight|a\.m\.|p\.m\.)\b/i;

const COUNTRY_ALIASES = {
  usa: "United States of America",
  us: "United States of America",
  america: "United States of America",
  "united states": "United States of America",
  uk: "United Kingdom",
  uae: "United Arab Emirates",
};

// Waiting to confirm morning vs night for an ambiguous time.
const pendingTime = new Map();

// Waiting for city/country so we can save the user's timezone.
const pendingTimezone = new Map();

export function hasPendingTimezone(chatId) {
  return pendingTimezone.has(String(chatId));
}

export function hasPendingReminder(chatId) {
  return pendingTime.has(String(chatId));
}

export function askForTimezone(chatId, title, rawTimePhrase) {
  pendingTimezone.set(String(chatId), { title, rawTimePhrase, country: null });
  return "quick one — what city or country are you in? so i get reminder times right.";
}

function norm(text) {
  return String(text || "").trim().toLowerCase();
}

function countryNameForQuery(input) {
  const q = norm(input);
  return COUNTRY_ALIASES[q] || input.trim();
}

function matchesCountry(cityRow, countryQuery) {
  const q = norm(countryQuery);
  const resolved = norm(countryNameForQuery(countryQuery));
  const name = norm(cityRow.country);
  return (
    name === q ||
    name === resolved ||
    name.includes(q) ||
    q.includes(name) ||
    String(cityRow.iso2).toLowerCase() === q ||
    String(cityRow.iso3).toLowerCase() === q
  );
}

function uniqueTimezones(rows) {
  return [...new Set(rows.map((r) => r.timezone).filter(Boolean))];
}

function lookupPlace(input, countryHint = null) {
  const place = input.trim();
  if (!place) return { status: "invalid" };

  if (countryHint) {
    const cityMatches = [
      ...cityTimezones.lookupViaCity(place),
      ...cityTimezones.findFromCityStateProvince(place),
    ].filter((c) => matchesCountry(c, countryHint));

    const timezones = uniqueTimezones(cityMatches);
    if (timezones.length === 1) {
      return { status: "ok", timezone: timezones[0] };
    }

    const q = norm(place);
    const fuzzy = cityTimezones.cityMapping.filter(
      (c) =>
        matchesCountry(c, countryHint) &&
        (norm(c.city).includes(q) || norm(c.city_ascii).includes(q)),
    );
    const fuzzyTz = uniqueTimezones(fuzzy);
    if (fuzzyTz.length === 1) {
      return { status: "ok", timezone: fuzzyTz[0] };
    }

    return { status: "invalid" };
  }

  const cityMatches = [
    ...cityTimezones.lookupViaCity(place),
    ...cityTimezones.findFromCityStateProvince(place),
  ];
  const cityTimezonesList = uniqueTimezones(cityMatches);
  if (cityTimezonesList.length === 1) {
    return { status: "ok", timezone: cityTimezonesList[0] };
  }

  const countryQuery = countryNameForQuery(place);
  const countryRows = cityTimezones.cityMapping.filter((c) =>
    matchesCountry(c, countryQuery),
  );
  const countryTz = uniqueTimezones(countryRows);

  if (countryTz.length === 1) {
    return { status: "ok", timezone: countryTz[0] };
  }

  if (countryTz.length > 1) {
    const label = countryRows[0]?.country || countryQuery;
    return { status: "ambiguous", country: label };
  }

  return { status: "invalid" };
}

export function continuePendingTimezone(chatId, userMessage) {
  const id = String(chatId);
  const entry = pendingTimezone.get(id);
  if (!entry) return null;

  const place = userMessage.trim();
  const lookup = lookupPlace(place, entry.country);

  if (lookup.status === "ambiguous") {
    entry.country = lookup.country;
    pendingTimezone.set(id, entry);
    return {
      reply: `which city though? ${lookup.country} has a few timezones.`,
    };
  }

  if (lookup.status === "invalid") {
    return {
      reply: entry.country
        ? "couldn't find that city — try again?"
        : "couldn't find that — try a city or country name?",
    };
  }

  pendingTimezone.delete(id);

  const reminderResult = startReminder(
    id,
    entry.title,
    entry.rawTimePhrase,
    lookup.timezone,
  );

  return {
    timezone: lookup.timezone,
    title: reminderResult.title,
    remind_at: reminderResult.remind_at,
    reply: `perfect 👍 | ${reminderResult.reply}`,
  };
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function hasTimeDisambiguator(rawPhrase) {
  return DISAMBIGUATORS.test(rawPhrase);
}

function parseTimePhrase(rawTimePhrase, timezone) {
  const nowInTz = toZonedTime(new Date(), timezone);
  const results = chrono.parse(rawTimePhrase, nowInTz, { forwardDate: true });

  if (!results.length) return null;

  const start = results[0].start;
  const year = start.get("year") ?? nowInTz.getFullYear();
  const month = start.get("month") ?? nowInTz.getMonth() + 1;
  const day = start.get("day") ?? nowInTz.getDate();
  const hour = start.get("hour") ?? 0;
  const minute = start.get("minute") ?? 0;

  const localIso = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00`;
  return fromZonedTime(localIso, timezone);
}

function formatAmbiguousQuestion(rawTimePhrase) {
  const timeMatch = rawTimePhrase.match(/\d{1,2}(:\d{2})?/);
  const timeStr = timeMatch ? timeMatch[0] : rawTimePhrase.trim();
  return `just to confirm — did you mean ${timeStr} in the morning or at night?`;
}

function isBareClockTime(phrase) {
  if (hasTimeDisambiguator(phrase)) return false;

  if (
    /\b(in\s+\d+|tomorrow|tonight|today|next\s+\w+|this\s+(morning|evening|afternoon))\b/i.test(
      phrase,
    )
  ) {
    return false;
  }

  return /\d{1,2}(:\d{2})?/.test(phrase);
}

function resolveReminderTime(rawTimePhrase, timezone) {
  const phrase = rawTimePhrase.trim();
  if (!phrase) return { status: "invalid" };

  if (isBareClockTime(phrase)) {
    return {
      status: "ambiguous",
      question: formatAmbiguousQuestion(phrase),
    };
  }

  const remindAt = parseTimePhrase(phrase, timezone);
  if (!remindAt) return { status: "invalid" };
  if (remindAt <= new Date()) return { status: "past" };

  return { status: "ok", remind_at: remindAt.toISOString() };
}

export function startReminder(chatId, title, rawTimePhrase, timezone) {
  const result = resolveReminderTime(rawTimePhrase, timezone);

  if (result.status === "ambiguous") {
    pendingTime.set(String(chatId), { title, rawTimePhrase });
    return { reply: result.question };
  }

  if (result.status === "past") {
    return { reply: "that time's already passed — when should i remind you?" };
  }

  if (result.status === "invalid") {
    return { reply: "i couldn't figure out that time — can you say it again?" };
  }

  return {
    reply: `got it — i'll remind you to ${title}`,
    title,
    remind_at: result.remind_at,
  };
}

export function continuePendingReminder(chatId, userReply, timezone) {
  const entry = pendingTime.get(String(chatId));
  if (!entry) return null;

  const combined = `${entry.rawTimePhrase} ${userReply.trim()}`;
  const result = resolveReminderTime(combined, timezone);

  if (result.status === "ambiguous") {
    return { reply: result.question };
  }

  if (result.status === "past") {
    pendingTime.delete(String(chatId));
    return { reply: "that time's already passed — when should i remind you?" };
  }

  if (result.status === "invalid") {
    return { reply: "still not sure on the time — morning or night?" };
  }

  pendingTime.delete(String(chatId));
  return {
    reply: `got it — i'll remind you to ${entry.title}`,
    title: entry.title,
    remind_at: result.remind_at,
  };
}

// --- Due reminder cron (sends reminders when remind_at is reached) ---

async function sendDueReminder(reminder) {
  const text = `⏰ reminder\n${reminder.title} 😊`;
  const sent = await bot.telegram.sendMessage(reminder.chat_id, text);

  if (!sent?.message_id) {
    throw new Error("Telegram did not confirm the message");
  }

  await markReminderCompleted(reminder.id);
  console.log("Reminder sent:", reminder.title);
}

let lastError = "";

async function checkDueReminders() {
  if (processing) return;
  processing = true;

  try {
    const now = new Date().toISOString();

    let data;
    try {
      const result = await supabase
        .from("reminders")
        .select("id, chat_id, title, remind_at")
        .eq("completed", false)
        .lte("remind_at", now)
        .order("remind_at", { ascending: true });

      if (result.error) {
        if (result.error.message !== lastError) {
          console.error("Scheduler DB error:", result.error.message);
          lastError = result.error.message;
        }
        return;
      }
      data = result.data;
      lastError = "";
    } catch (err) {
      if (err.message !== lastError) {
        console.error("Scheduler network error:", err.message);
        lastError = err.message;
      }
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
  { noOverlap: true },
);

console.log("Reminder scheduler running (checks every minute)");
