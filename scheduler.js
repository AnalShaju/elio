import cron from "node-cron";
import dotenv from "dotenv";
import * as chrono from "chrono-node";
import cityTimezones from "city-timezones";
import { fromZonedTime, toZonedTime } from "date-fns-tz";
import { claimReminder, getRecentMessages, releaseReminder, supabase } from "./supabase.js";
import { composeReply, splitIntoBubbles } from "./llm.js";

dotenv.config();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let telegram = null;
let schedulerStarted = false;
let processing = false;

// --- Reminder time parsing (chrono-node + date-fns-tz) ---

// \bpm\b misses "5pm" — digit and letter share a word-char boundary.
const DISAMBIGUATORS =
  /\b(morning|night|evening|noon|midnight|a\.m\.|p\.m\.)\b|(?:\d{1,2}(:\d{2})?\s*(?:am|pm)|\d{1,2}(?:am|pm))\b/i;

const COUNTRY_ALIASES = {
  usa: "United States of America",
  us: "United States of America",
  america: "United States of America",
  "united states": "United States of America",
  uk: "United Kingdom",
  uae: "United Arab Emirates",
  india: "India",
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
  return { type: "timezone_needed", title, timePhrase: rawTimePhrase };
}

export function resumePendingTimezone(chatId, title, rawTimePhrase) {
  pendingTimezone.set(String(chatId), {
    title,
    rawTimePhrase,
    country: null,
  });
}

function parseReminderFromUserText(text) {
  const t = String(text || "").trim();
  if (!t) return null;

  const hasTime =
    /\b(at\s+)?\d{1,2}(:\d{2})?\s*(?:am|pm)?\b/i.test(t) ||
    /\b\d{1,2}(?:am|pm)\b/i.test(t) ||
    /\b(tomorrow|tonight|in\s+\d+\s+min)/i.test(t);

  const hasIntent =
    /\b(remind|ping me|don't let me forget|forget to)\b/i.test(t) ||
    (hasTime && /\b(call|check|take|do|to)\b/i.test(t));

  if (!hasIntent || !hasTime) return null;

  const timeMatch =
    t.match(
      /\b(at\s+)?(\d{1,2}(:\d{2})?\s*(?:am|pm)?|\d{1,2}(?:am|pm)|tomorrow(?:\s+(?:at\s+)?\d{1,2}(:\d{2})?)?|tonight|in\s+\d+\s+min(?:ute)?s?)\b/i,
    ) || t.match(/\bat\s+(\d{1,2}(:\d{2})?)\b/i);

  if (!timeMatch) return null;

  let timePhrase = timeMatch[0].trim();
  if (/^at\s+/i.test(timePhrase)) {
    timePhrase = timePhrase.replace(/^at\s+/i, "").trim();
  }

  let title = "reminder";
  const toMatch = t.match(/\bto\s+(.+)$/i);
  if (toMatch) {
    title = toMatch[1].trim();
  } else {
    const callMatch = t.match(/\b(call|check|take)\s+(.+)$/i);
    if (callMatch) title = `${callMatch[1]} ${callMatch[2]}`.trim();
  }

  title = title.replace(/\s+at\s+\d.*$/i, "").trim() || "reminder";

  return { title, timePhrase };
}

export function parseReminderRequest(text) {
  return parseReminderFromUserText(text);
}

function enrichTimePhrase(timePhrase, history) {
  if (
    /\b(tomorrow|tonight|today|\dam\b|\bpm\b|morning|evening|noon)\b/i.test(
      timePhrase,
    )
  ) {
    return timePhrase;
  }

  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role !== "assistant") continue;
    const text = msg.content;
    if (/\btomorrow\b/i.test(text)) return `${timePhrase} tomorrow`;
    if (/\btonight\b/i.test(text)) return `${timePhrase} tonight`;
    if (/\bthis morning\b/i.test(text)) return `${timePhrase} morning`;
    break;
  }

  return timePhrase;
}

export function findReminderInHistory(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role !== "user") continue;
    const parsed = parseReminderFromUserText(msg.content);
    if (parsed) {
      return {
        ...parsed,
        timePhrase: enrichTimePhrase(parsed.timePhrase, history.slice(i)),
      };
    }
  }
  return null;
}

export function looksLikePlaceAnswer(text) {
  const t = String(text || "").trim();
  if (t.length < 2 || t.length > 50) return false;
  if (/[?]/.test(t)) return false;
  if (/^\d+$/.test(t)) return false;
  if (/\b(remind|when|what|why|how|who|where)\b/i.test(t)) return false;
  return true;
}

export function assistantAskedForTimezone(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role !== "assistant") continue;
    return /\b(city|timezone|where are you|what country|where you're based|get the time right|where are you based)\b/i.test(
      msg.content,
    );
  }
  return false;
}

export function replyAsksForTimezone(reply) {
  return /\b(city|timezone|where are you|what country|where you're based|get the time right|where are you based)\b/i.test(
    String(reply || ""),
  );
}

function norm(text) {
  return String(text || "")
    .trim()
    .toLowerCase();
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

function dedupeCityRows(rows) {
  const seen = new Set();
  return rows.filter((row) => {
    const key = `${row.city}|${row.province}|${row.country}|${row.timezone}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function lookupPlace(input, countryHint = null) {
  const place = input.trim();
  if (!place) return { status: "invalid" };

  if (countryHint) {
    const cityMatches = dedupeCityRows([
      ...cityTimezones.lookupViaCity(place),
      ...cityTimezones.findFromCityStateProvince(place),
    ]).filter((c) => matchesCountry(c, countryHint));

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

  const cityMatches = dedupeCityRows([
    ...cityTimezones.lookupViaCity(place),
    ...cityTimezones.findFromCityStateProvince(place),
  ]);
  const cityTimezonesList = uniqueTimezones(cityMatches);
  if (cityTimezonesList.length === 1) {
    return { status: "ok", timezone: cityTimezonesList[0] };
  }

  if (cityMatches.length > 0) {
    const exact = cityMatches.filter(
      (c) => norm(c.city) === norm(place) || norm(c.city_ascii) === norm(place),
    );
    const exactTz = uniqueTimezones(exact);
    if (exactTz.length === 1) {
      return { status: "ok", timezone: exactTz[0] };
    }

    const provinceMatches = cityMatches.filter(
      (c) =>
        norm(c.province) === norm(place) || norm(c.state_ansi) === norm(place),
    );
    const provinceTz = uniqueTimezones(provinceMatches);
    if (provinceTz.length === 1) {
      return { status: "ok", timezone: provinceTz[0] };
    }

    if (exactTz.length > 1 || provinceTz.length > 1) {
      const country =
        exact[0]?.country ||
        provinceMatches[0]?.country ||
        cityMatches[0]?.country ||
        place;
      return { status: "ambiguous", country };
    }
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
      event: { type: "timezone_ambiguous_city", country: lookup.country },
    };
  }

  if (lookup.status === "invalid") {
    return {
      event: {
        type: "timezone_invalid",
        hadCountryHint: Boolean(entry.country),
      },
    };
  }

  pendingTimezone.delete(id);

  const reminderResult = startReminder(
    id,
    entry.title,
    entry.rawTimePhrase,
    lookup.timezone,
  );

  if (reminderResult.remind_at) {
    return {
      timezone: lookup.timezone,
      title: reminderResult.title,
      remind_at: reminderResult.remind_at,
      event: {
        type: "timezone_saved_reminder_set",
        timezone: lookup.timezone,
        title: reminderResult.title,
        when: reminderResult.when,
      },
    };
  }

  return {
    timezone: lookup.timezone,
    event: {
      type: "timezone_saved_reminder_pending",
      timezone: lookup.timezone,
      next: reminderResult.event,
    },
  };
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function hasTimeDisambiguator(rawPhrase) {
  return DISAMBIGUATORS.test(rawPhrase);
}

function formatReminderTime(isoUtc, timezone) {
  return new Date(isoUtc).toLocaleString("en-IN", {
    timeZone: timezone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

export { formatReminderTime };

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

function normalizeTimePhrase(phrase) {
  return String(phrase || "")
    .trim()
    .replace(/(\d)\s*:\s*(\d)/g, "$1:$2")
    .replace(/\s+/g, " ");
}

function extractClock(phrase) {
  const withMinutesMeridiem = phrase.match(/\b(\d{1,2}):(\d{2})\s*(am|pm)\b/i);
  if (withMinutesMeridiem) {
    return { hour: withMinutesMeridiem[1], minute: withMinutesMeridiem[2] };
  }

  const withMinutes = phrase.match(/\b(\d{1,2}):(\d{2})\b/);
  if (withMinutes) {
    return { hour: withMinutes[1], minute: withMinutes[2] };
  }

  const gluedMeridiem = phrase.match(/\b(\d{1,2})(am|pm)\b/i);
  if (gluedMeridiem) {
    return { hour: gluedMeridiem[1], minute: "00" };
  }

  const withMeridiem = phrase.match(/\b(\d{1,2})\s*(am|pm)\b/i);
  if (withMeridiem) {
    return { hour: withMeridiem[1], minute: "00" };
  }

  const hourOnly = phrase.match(/\b(\d{1,2})\b/);
  if (hourOnly) {
    return { hour: hourOnly[1], minute: "00" };
  }

  return null;
}

function parseMeridiem(text) {
  const t = text.toLowerCase();
  if (/pm|p\.m\.|night|evening/.test(t)) return "pm";
  if (/am|a\.m\.|morning/.test(t)) return "am";
  return null;
}

function extractDateWords(phrase) {
  return phrase
    .replace(/\bat\b/gi, "")
    .replace(/\b\d{1,2}(:\d{2})?\s*(am|pm)?\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function buildDisambiguatedPhrase(rawTimePhrase, userReply) {
  const raw = normalizeTimePhrase(rawTimePhrase);
  const reply = normalizeTimePhrase(userReply);
  const rawClock = extractClock(raw);
  const replyClock = extractClock(reply);
  const replyMeridiem = parseMeridiem(reply);

  if (replyMeridiem && replyClock) {
    let minute = replyClock.minute;
    if (
      minute === "00" &&
      rawClock?.minute &&
      rawClock.minute !== "00" &&
      replyClock.hour === rawClock.hour
    ) {
      minute = rawClock.minute;
    }

    const dateWords = extractDateWords(raw);
    const timePart = `${replyClock.hour}:${minute} ${replyMeridiem}`;
    return dateWords ? `${dateWords} ${timePart}` : timePart;
  }

  const meridiem = parseMeridiem(reply);
  if (meridiem && rawClock) {
    const dateWords = extractDateWords(raw);
    const timePart = `${rawClock.hour}:${rawClock.minute} ${meridiem}`;
    return dateWords ? `${dateWords} ${timePart}` : timePart;
  }

  return null;
}

function ambiguousTimeEvent(rawTimePhrase) {
  const timeMatch = rawTimePhrase.match(/\d{1,2}(:\d{2})?/);
  const timeStr = timeMatch ? timeMatch[0] : rawTimePhrase.trim();
  return { type: "reminder_time_ambiguous", timeStr };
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
  const phrase = normalizeTimePhrase(rawTimePhrase);
  if (!phrase) return { status: "invalid" };

  if (isBareClockTime(phrase)) {
    return {
      status: "ambiguous",
      event: ambiguousTimeEvent(phrase),
    };
  }

  const remindAt = parseTimePhrase(phrase, timezone);
  if (!remindAt) return { status: "invalid" };
  // Allow ~30s grace while the message is being processed
  if (remindAt.getTime() < Date.now() - 30_000) {
    return { status: "past" };
  }

  return { status: "ok", remind_at: remindAt.toISOString() };
}

export function startReminder(chatId, title, rawTimePhrase, timezone) {
  const result = resolveReminderTime(rawTimePhrase, timezone);

  if (result.status === "ambiguous") {
    pendingTime.set(String(chatId), { title, rawTimePhrase });
    return { event: result.event };
  }

  if (result.status === "past") {
    return { event: { type: "reminder_time_past" } };
  }

  if (result.status === "invalid") {
    return { event: { type: "reminder_time_invalid" } };
  }

  const when = formatReminderTime(result.remind_at, timezone);

  return {
    event: { type: "reminder_saved", title, when },
    title,
    remind_at: result.remind_at,
    when,
  };
}

export function continuePendingReminder(chatId, userReply, timezone) {
  const entry = pendingTime.get(String(chatId));
  if (!entry) return null;

  if (!timezone) {
    return {
      event: { type: "timezone_needed", title: entry.title, timePhrase: entry.rawTimePhrase },
    };
  }

  const combined =
    buildDisambiguatedPhrase(entry.rawTimePhrase, userReply) ||
    `${entry.rawTimePhrase} ${userReply.trim()}`;

  const result = resolveReminderTime(combined, timezone);

  if (result.status === "ambiguous") {
    return { event: result.event };
  }

  if (result.status === "past") {
    pendingTime.delete(String(chatId));
    return { event: { type: "reminder_time_past" } };
  }

  if (result.status === "invalid") {
    return { event: { type: "reminder_time_still_ambiguous" } };
  }

  pendingTime.delete(String(chatId));
  const when = formatReminderTime(result.remind_at, timezone);
  return {
    event: { type: "reminder_saved", title: entry.title, when },
    title: entry.title,
    remind_at: result.remind_at,
    when,
  };
}

// --- Due reminder cron (sends reminders when remind_at is reached) ---

async function sendDueReminder(reminder) {
  const claimed = await claimReminder(reminder.id);
  if (!claimed) return;

  try {
    const history = await getRecentMessages(claimed.chat_id, 10);
    const text = await composeReply(
      { type: "reminder_fire", title: claimed.title },
      "",
      history,
      [],
    );

    const bubbles = splitIntoBubbles(text);
    if (bubbles.length === 0) {
      throw new Error("Empty reminder ping text");
    }

    let lastSent = null;
    for (let i = 0; i < bubbles.length; i++) {
      lastSent = await telegram.sendMessage(claimed.chat_id, bubbles[i]);
      if (i < bubbles.length - 1) await sleep(300);
    }

    if (!lastSent?.message_id) {
      throw new Error("Telegram did not confirm the message");
    }

    console.log("Reminder sent:", claimed.title);
  } catch (err) {
    await releaseReminder(claimed.id);
    throw err;
  }
}

async function cancelDuplicateReminder(reminder) {
  try {
    await claimReminder(reminder.id);
  } catch (err) {
    console.error("Failed to cancel duplicate reminder:", reminder.id, err.message);
  }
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

    const seen = new Set();

    for (let i = 0; i < data.length; i++) {
      const reminder = data[i];
      const key = `${reminder.chat_id}:${reminder.title}`;

      if (seen.has(key)) {
        await cancelDuplicateReminder(reminder);
        continue;
      }

      seen.add(key);

      if (i > 0) {
        await sleep(400);
      }

      try {
        await sendDueReminder(reminder);
      } catch (err) {
        console.error("Failed to send reminder:", reminder.id, err.message);
      }
    }
  } finally {
    processing = false;
  }
}

export function startReminderScheduler(bot) {
  if (schedulerStarted) {
    console.warn("Reminder scheduler already running — skipping duplicate start");
    return;
  }

  telegram = bot.telegram;
  schedulerStarted = true;

  cron.schedule(
    "* * * * *",
    () => {
      checkDueReminders().catch((err) => {
        console.error("Scheduler error:", err.message);
      });
    },
    { noOverlap: true, recoverMissedExecutions: false },
  );

  console.log("Reminder scheduler running (checks every minute)");
}
