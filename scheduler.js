import cron from "node-cron";
import dotenv from "dotenv";
import * as chrono from "chrono-node";
import cityTimezones from "city-timezones";
import { fromZonedTime, toZonedTime } from "date-fns-tz";
import { claimReminder, releaseReminder, supabase } from "./supabase.js";
import { composeReply, splitIntoBubbles } from "./llm.js";
import { track } from "./lib/posthog.js";
import { setCurrentCity } from "./lib/session.js";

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

// The city-timezones library uses only current official names — so common
// former/alternate names miss. Map them to the name the library indexes.
const CITY_ALIASES = {
  bangalore: "bengaluru",
  bombay: "mumbai",
  calcutta: "kolkata",
  madras: "chennai",
  peking: "beijing",
  saigon: "ho chi minh city",
};

// Waiting to confirm morning vs night for an ambiguous time.
const pendingTime = new Map();

// Waiting for city/country so we can save the user's timezone.
const pendingTimezone = new Map();

// An unanswered clarifying question (morning/night? which city?) shouldn't
// haunt the conversation forever. If the user never replies and comes back
// hours/days later, a totally unrelated message would otherwise get merged
// into this stale state instead of being handled fresh.
const PENDING_STATE_TTL_MS = 10 * 60 * 1000;

export function hasPendingTimezone(chatId) {
  const id = String(chatId);
  const entry = pendingTimezone.get(id);
  if (!entry) return false;
  if (Date.now() - entry.createdAt > PENDING_STATE_TTL_MS) {
    pendingTimezone.delete(id);
    return false;
  }
  return true;
}

export function hasPendingReminder(chatId) {
  const id = String(chatId);
  const entry = pendingTime.get(id);
  if (!entry) return false;
  if (Date.now() - entry.createdAt > PENDING_STATE_TTL_MS) {
    pendingTime.delete(id);
    return false;
  }
  return true;
}

export function clearPendingReminderState(chatId) {
  const id = String(chatId);
  pendingTime.delete(id);
  pendingTimezone.delete(id);
}

export function askForTimezone(chatId, title, rawTimePhrase, history = []) {
  const phrase = resolveTimePhraseForPending(rawTimePhrase, history);
  pendingTimezone.set(String(chatId), {
    title,
    rawTimePhrase: phrase,
    country: null,
    createdAt: Date.now(),
  });
  track("timezone_asked", chatId);
  return { type: "timezone_needed", title, timePhrase: phrase };
}

export function resumePendingTimezone(chatId, title, rawTimePhrase, history = []) {
  pendingTimezone.set(String(chatId), {
    title,
    rawTimePhrase: resolveTimePhraseForPending(rawTimePhrase, history),
    country: null,
    createdAt: Date.now(),
  });
}

// Rebuild AM/PM (or "what time?") pending state from chat history after a
// Railway restart / multi-instance miss wiped the in-memory Map.
export function resumePendingReminder(chatId, title, rawTimePhrase, history = []) {
  pendingTime.set(String(chatId), {
    title,
    rawTimePhrase: resolveTimePhraseForPending(rawTimePhrase, history),
    createdAt: Date.now(),
  });
}

// Last assistant turn asked morning vs night / am vs pm / exact clock time.
export function assistantAskedForTimeClarification(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role !== "assistant") continue;
    const text = String(msg.content || "");

    // Timezone questions are a different follow-up path.
    if (
      /\b(city|timezone|where are you|what country|where you're based|where are you based|get the time right)\b/i.test(
        text,
      )
    ) {
      return false;
    }

    return (
      /\b(am or pm|a\.m\.|p\.m\.|morning or (?:night|evening)|what time|which time|exact time)\b/i.test(
        text,
      ) ||
      /\b\d{1,2}(?::\d{2})?\s*(?:am or pm|a\.m\. or p\.m\.)\b/i.test(text)
    );
  }
  return false;
}

// Short answer that finishes an am/pm or "what time?" question: "pm", "am",
// "7:50 am", "morning", "in 5 minutes", etc.
export function looksLikeTimeClarificationAnswer(text) {
  const t = String(text || "").trim();
  if (!t || t.length > 60) return false;
  if (/[?]/.test(t)) return false;
  if (/\b(remind|cancel|weather|news)\b/i.test(t)) return false;

  if (
    /^(am|pm|a\.m\.|p\.m\.|morning|evening|night|noon|midnight)\b/i.test(t)
  ) {
    return true;
  }

  if (parseMeridiem(t) && extractClock(t)) return true;

  if (/\bin\s+\d+\s*(min|mins|minute|minutes|hour|hours)\b/i.test(t)) {
    return true;
  }

  return /\b\d{1,2}(?:[:;,.\u00B7]\d{1,2})?\s*(?:am|pm)?\b/i.test(t);
}

// Common misspellings/shorthand for relative days so chrono and the reminder
// detectors don't silently miss them (e.g. "Tommorow", "tmrw", "tonite").
function fixDateTypos(phrase) {
  return String(phrase || "")
    .replace(/\bt[oa]?m+[oa]r+[oa]w\b/gi, "tomorrow")
    .replace(/\btmrw?\b/gi, "tomorrow")
    .replace(/\btonite\b/gi, "tonight");
}

function normalizeTimePhrase(phrase) {
  let s = fixDateTypos(String(phrase || "").trim());

  // People use ; , . instead of : (8;09, 8.09, 8,09).
  s = s.replace(/(\d)\s*[,;.](\d)/g, "$1:$2");
  s = s.replace(/(\d)\s*:\s*(\d)/g, "$1:$2");

  // Single-digit minutes: 8:9 → 8:09, 12:5 → 12:05.
  s = s.replace(/\b(\d{1,2}):(\d)(?!\d)/g, "$1:0$2");

  return s.replace(/\s+/g, " ").trim();
}

function parseReminderRequest(text) {
  const t = fixDateTypos(String(text || "").trim());
  if (!t) return null;

  const hasTime =
    /\b(at\s+)?\d{1,2}(?:[:;,.\u00B7]\d{1,2})?\s*(?:am|pm)?\b/i.test(t) ||
    /\b\d{1,2}(?:am|pm)\b/i.test(t) ||
    /\b(tomorrow|tonight|in\s+\d+\s+min)/i.test(t);

  const hasIntent =
    /\b(remind|ping me|don't let me forget|forget to)\b/i.test(t) ||
    (hasTime && /\b(call|check|take|do|to)\b/i.test(t));

  if (!hasIntent || !hasTime) return null;

  const timeMatch =
    t.match(
      /\b(?:at\s+)?(\d{1,2}[:;,.\u00B7]\d{1,2}\s*(?:am|pm)?|\d{1,2}\s*(?:am|pm)|tomorrow(?:\s+(?:at\s+)?\d{1,2}(?:[:;,.\u00B7]\d{1,2})?)?|tonight|in\s+\d+\s+min(?:ute)?s?)\b/i,
    ) || t.match(/\bat\s+(\d{1,2}(?:[:;,.\u00B7]\d{1,2})?)\b/i);

  if (!timeMatch) return null;

  let timePhrase = normalizeTimePhrase(timeMatch[1] || timeMatch[0]);

  let title = "reminder";
  const toMatch = t.match(/\bto\s+(.+)$/i);
  if (toMatch) {
    title = toMatch[1].trim();
  } else {
    const callMatch = t.match(/\b(call|check|take)\s+(.+)$/i);
    if (callMatch) title = `${callMatch[1]} ${callMatch[2]}`.trim();
  }

  title =
    title.replace(/\s+at\s+\d[\d:;.,\u00B7]*.*$/i, "").trim() || "reminder";

  return { title, timePhrase };
}

export { parseReminderRequest };

function enrichTimePhrase(timePhrase, history) {
  if (
    /\b(today|tomorrow|tonight|\dam\b|\bpm\b|morning|evening|noon)\b/i.test(
      timePhrase,
    )
  ) {
    return timePhrase;
  }

  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role !== "user") continue;
    const text = msg.content;
    if (/\btoday\b/i.test(text)) return `${timePhrase} today`;
    if (/\btomorrow\b/i.test(text)) return `${timePhrase} tomorrow`;
    if (/\btonight\b/i.test(text)) return `${timePhrase} tonight`;
  }

  return timePhrase;
}

export function findTimePhraseInHistory(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role !== "user") continue;

    const normalized = normalizeTimePhrase(String(msg.content || "").trim());
    if (!normalized) continue;

    const hasDate = /\b(today|tomorrow|tonight)\b/i.test(normalized);
    const hasClock =
      /\b\d{1,2}(?:[:;,.\u00B7]\d{1,2})?\s*(?:am|pm)\b/i.test(normalized) ||
      /\b\d{1,2}(?:am|pm)\b/i.test(normalized);

    if (hasDate && hasClock) return normalized;
    if (/\b(today|tomorrow|tonight)\s+\d/i.test(normalized)) return normalized;
  }

  return null;
}

function resolveTimePhraseForPending(rawTimePhrase, history) {
  let phrase = normalizeTimePhrase(rawTimePhrase);

  if (!/\b(today|tomorrow|tonight)\b/i.test(phrase)) {
    const fromHistory = findTimePhraseInHistory(history);
    if (fromHistory) {
      phrase = fromHistory;
    } else {
      phrase = enrichTimePhrase(phrase, history);
    }
  }

  return phrase;
}

function findReminderTitleInHistory(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role !== "user") continue;

    const parsed = parseReminderRequest(msg.content);
    if (parsed?.title) return parsed.title;

    const toMatch = String(msg.content || "").match(
      /\bremind(?:\s+me)?\s+to\s+(.+)$/i,
    );
    if (toMatch) {
      return toMatch[1]
        .replace(/\s+(at|on|by)\s+.+$/i, "")
        .trim();
    }
  }

  return null;
}

export function findReminderInHistory(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role !== "user") continue;

    const slice = history.slice(0, i + 1);
    const parsed = parseReminderRequest(msg.content);
    if (parsed) {
      return {
        ...parsed,
        timePhrase: resolveTimePhraseForPending(
          parsed.timePhrase,
          slice,
        ),
      };
    }

    const timePhrase = findTimePhraseInHistory(slice);
    if (timePhrase) {
      const title = findReminderTitleInHistory(history.slice(0, i));
      if (title) {
        return { title, timePhrase };
      }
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
    if (/\b(weather|forecast|temperature|rain|news|score)\b/i.test(msg.content)) {
      return false;
    }
    return /\b(city|timezone|where are you|what country|where you're based|get the time right|where are you based)\b/i.test(
      msg.content,
    );
  }
  return false;
}

export function replyAsksForTimezone(reply) {
  const text = String(reply || "");
  if (/\b(weather|forecast|temperature|rain|news|score)\b/i.test(text)) {
    return false;
  }
  return /\b(city|timezone|where are you|what country|where you're based|get the time right|where are you based)\b/i.test(
    text,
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

// "yes bangalore" / "yeah pune" — the user is answering with a city; strip
// the confirmation prefix so lookup sees the actual place name.
function stripAffirmativePrefix(text) {
  return String(text || "")
    .trim()
    .replace(/^(yes|yeah|yep|yup|ya|sure|okay|ok|nope|nah|no)[\s,.-]+/i, "")
    .trim();
}

function applyCityAlias(place) {
  const key = norm(place);
  return CITY_ALIASES[key] || place;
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

  // Handle "yes bangalore", "yeah pune" — strip the confirmation prefix so
  // lookup only sees the actual place, then try common historical aliases
  // (bangalore -> bengaluru, bombay -> mumbai, ...) when the raw name misses.
  const rawInput = userMessage.trim();
  const strippedPlace = stripAffirmativePrefix(rawInput) || rawInput;
  const aliasedPlace = applyCityAlias(strippedPlace);

  let lookup = lookupPlace(strippedPlace, entry.country);
  if (lookup.status === "invalid" && aliasedPlace !== strippedPlace) {
    lookup = lookupPlace(aliasedPlace, entry.country);
  }

  if (lookup.status === "ambiguous") {
    entry.country = lookup.country;
    entry.createdAt = Date.now();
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

  // Remember the city the user just confirmed so "here"/"my city" in later
  // searches uses THIS conversation's city, not a stale Mem0 memory.
  setCurrentCity(id, strippedPlace);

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

// Only truly specific clock words count as an explicit time. "morning",
// "afternoon", "evening", "night", "tonight" are ranges — chrono guesses a
// clock hour (e.g. morning -> 06:00) and per brain.md we must ask instead of
// guessing. Noon and midnight are exact clock times, so they pass through.
const TIME_OF_DAY_WORDS = /\b(noon|midnight)\b/i;

// Parses a phrase into { hasExplicitTime, remindAt }, or null if unparseable.
// hasExplicitTime is false when the user gave a day but no time ("tomorrow",
// "friday") — the caller treats that as incomplete input and asks for a time
// rather than assuming one. remindAt is only computed when a time is present.
function analyzeTimePhrase(rawTimePhrase, timezone) {
  const phrase = normalizeTimePhrase(rawTimePhrase);

  // Timezone handling: chrono resolves relative words ("tomorrow", "friday")
  // against a reference "now". toZonedTime shifts the current instant so its
  // wall-clock fields match the user's stored timezone, so chrono computes
  // "tomorrow" from the USER'S local calendar day — not server/UTC time.
  // We then rebuild the chosen local date/time and fromZonedTime converts it
  // back to the correct UTC instant. Do NOT pass a plain new Date() here or a
  // late-night user (e.g. IST/UTC+5:30) could get the wrong calendar day.
  const nowInTz = toZonedTime(new Date(), timezone);
  const results = chrono.parse(phrase, nowInTz, { forwardDate: true });

  if (!results.length) return null;

  const start = results[0].start;

  // chrono back-fills hour/minute with the CURRENT time when the user gives no
  // clock. A time only counts as real when it's a certain clock value ("5pm")
  // or a time-of-day word ("tonight", "morning"); otherwise the reminder is
  // incomplete and we ask the user instead of guessing.
  const hasExplicitTime =
    start.isCertain("hour") || TIME_OF_DAY_WORDS.test(phrase);
  if (!hasExplicitTime) {
    return { hasExplicitTime: false, remindAt: null };
  }

  const year = start.get("year") ?? nowInTz.getFullYear();
  const month = start.get("month") ?? nowInTz.getMonth() + 1;
  const day = start.get("day") ?? nowInTz.getDate();
  const hour = start.get("hour");
  const minute = start.get("minute") ?? 0;

  const localIso = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00`;
  return { hasExplicitTime: true, remindAt: fromZonedTime(localIso, timezone) };
}

function extractClock(phrase) {
  const normalized = normalizeTimePhrase(phrase);

  const withMinutesMeridiem = normalized.match(
    /\b(\d{1,2})[:;,.\u00B7](\d{1,2})\s*(am|pm)\b/i,
  );
  if (withMinutesMeridiem) {
    return {
      hour: withMinutesMeridiem[1],
      minute: String(withMinutesMeridiem[2]).padStart(2, "0"),
    };
  }

  const withMinutes = normalized.match(/\b(\d{1,2})[:;,.\u00B7](\d{1,2})\b/);
  if (withMinutes) {
    return {
      hour: withMinutes[1],
      minute: String(withMinutes[2]).padStart(2, "0"),
    };
  }

  const gluedMeridiem = normalized.match(/\b(\d{1,2})(am|pm)\b/i);
  if (gluedMeridiem) {
    return { hour: gluedMeridiem[1], minute: "00" };
  }

  const withMeridiem = normalized.match(/\b(\d{1,2})\s*(am|pm)\b/i);
  if (withMeridiem) {
    return { hour: withMeridiem[1], minute: "00" };
  }

  const hourOnly = normalized.match(/\b(\d{1,2})\b/);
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
    .replace(/\b\d{1,2}(?:[:;,.\u00B7]\d{1,2})?\s*(?:am|pm)?\b/gi, "")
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
  const clock = extractClock(rawTimePhrase);
  const timeStr = clock ? `${clock.hour}:${clock.minute}` : normalizeTimePhrase(rawTimePhrase);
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

  return /\b\d{1,2}(?:[:;,.\u00B7]\d{1,2})?\b/.test(normalizeTimePhrase(phrase));
}

// chrono has no notion of a "now" instant — it needs an actual clock time or
// date word to parse anything. Without this, "bump it to now" silently fails
// to resolve and the caller falls back to a no-op title "update" that never
// touches remind_at, so the bot confirms a change that never happened.
const NOW_WORDS = /\b(now|right now|immediately|straight ?away|asap)\b/i;

function resolveReminderTime(rawTimePhrase, timezone) {
  const phrase = normalizeTimePhrase(rawTimePhrase);
  if (!phrase) return { status: "invalid" };

  if (NOW_WORDS.test(phrase)) {
    return { status: "ok", remind_at: new Date().toISOString() };
  }

  if (isBareClockTime(phrase)) {
    return {
      status: "ambiguous",
      event: ambiguousTimeEvent(phrase),
    };
  }

  const parsed = analyzeTimePhrase(phrase, timezone);
  if (!parsed) return { status: "invalid" };

  // Day given but no time — treat as incomplete input and ask the user for a
  // time, mirroring the missing-timezone flow. Never default to now/9am here.
  if (!parsed.hasExplicitTime) {
    return { status: "time_needed" };
  }

  const remindAt = parsed.remindAt;
  // Allow ~30s grace while the message is being processed
  if (remindAt.getTime() < Date.now() - 30_000) {
    return { status: "past" };
  }

  return { status: "ok", remind_at: remindAt.toISOString() };
}

export function resolveReminderAt(rawTimePhrase, timezone) {
  const result = resolveReminderTime(normalizeTimePhrase(rawTimePhrase), timezone);
  if (result.status !== "ok") return null;
  return result.remind_at;
}

function clockPhraseFromRemindAt(isoUtc, timezone) {
  const local = toZonedTime(new Date(isoUtc), timezone);
  let hour = local.getHours();
  const minute = local.getMinutes();
  const meridiem = hour >= 12 ? "pm" : "am";
  hour %= 12;
  if (hour === 0) hour = 12;
  const minutePart = minute ? `:${String(minute).padStart(2, "0")}` : "";
  return `${hour}${minutePart} ${meridiem}`;
}

export function inferTimeCorrectionPhrase(
  userMessage,
  history,
  lastRemindAt,
  timezone,
) {
  const msg = String(userMessage || "").trim();
  const lower = msg.toLowerCase();

  const isCorrection =
    /\b(not|actually|instead|change|meant|wrong|wait|correction|my bad)\b/i.test(
      lower,
    ) || /\b(today|tomorrow|tonight)\b/i.test(msg);

  if (!isCorrection) return null;

  const historyWithCurrent = [...history, { role: "user", content: msg }];
  const fromHistory = findTimePhraseInHistory(historyWithCurrent);
  if (fromHistory) return fromHistory;

  const rejectsTomorrow = /\bnot\s+tomorrow\b/i.test(lower);
  const wantsToday = /\btoday\b/i.test(lower) || rejectsTomorrow;
  const wantsTomorrow = /\btomorrow\b/i.test(lower) && !rejectsTomorrow;

  if (!wantsToday && !wantsTomorrow) return null;

  const msgClock = extractClock(msg);
  const clock = msgClock
    ? `${msgClock.hour}:${msgClock.minute} ${parseMeridiem(msg) || "pm"}`
    : clockPhraseFromRemindAt(lastRemindAt, timezone);

  const dateWord = wantsToday ? "today" : "tomorrow";
  return `${dateWord} ${clock}`;
}

export function startReminder(chatId, title, rawTimePhrase, timezone) {
  const phrase = normalizeTimePhrase(rawTimePhrase);
  const result = resolveReminderTime(phrase, timezone);

  if (result.status === "ambiguous") {
    pendingTime.set(String(chatId), {
      title,
      rawTimePhrase: phrase,
      createdAt: Date.now(),
    });
    return { event: result.event };
  }

  // Day known but no time: store the incomplete reminder (same pendingTime map
  // used for morning/night disambiguation) and ask for a time — mirrors how
  // askForTimezone stashes the reminder and asks for a city. The stored
  // rawTimePhrase keeps the day, so the user's reply only needs to add a time.
  if (result.status === "time_needed") {
    pendingTime.set(String(chatId), {
      title,
      rawTimePhrase: phrase,
      createdAt: Date.now(),
    });
    return { event: { type: "reminder_time_needed", title } };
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

  // Reply still had no usable time — keep the pending reminder and ask again,
  // just like the timezone flow re-asks when the city can't be resolved.
  if (result.status === "time_needed") {
    return { event: { type: "reminder_time_needed", title: entry.title } };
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

// Wall-clock cap on any external call so a hung network request can't lock
// the whole scheduler behind `processing = true`. Node-fetch/Telegraf don't
// enforce a hard timeout by default, so we do it here.
const REMINDER_CALL_TIMEOUT_MS = 20_000;

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// Cleaner than "reminder: <title>": read as a nudge, not a stack trace.
// Used only when the LLM ping composition fails, so the user still gets
// notified at the right minute instead of hours late.
function fallbackReminderText(title) {
  const clean = String(title || "").trim();
  if (!clean || clean.toLowerCase() === "reminder") {
    return "hey — your reminder just hit ⏰";
  }
  return `hey — reminder: ${clean} ⏰`;
}

// Reminder pings used to receive recent chat history, and the LLM would
// continue the previous topic (e.g. Rolex gifts) instead of firing the
// actual task ("drink water"). Gate on title keywords so a drifted reply
// never reaches the user.
function reminderPingMatchesTitle(text, title) {
  const reply = String(text || "").toLowerCase();
  const task = String(title || "").toLowerCase().trim();
  if (!reply || !task) return false;

  const stop = new Set([
    "a",
    "an",
    "the",
    "to",
    "for",
    "and",
    "or",
    "my",
    "me",
    "at",
    "on",
    "in",
    "of",
    "is",
    "it",
    "do",
    "be",
    "up",
    "hey",
    "reminder",
    "remind",
    "ping",
    "time",
  ]);

  const keywords = task
    .split(/[^a-z0-9]+/i)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !stop.has(w));

  if (keywords.length === 0) {
    // Title was too generic ("call", "go") — accept any usable ping.
    return true;
  }

  return keywords.some((word) => reply.includes(word));
}

async function composeReminderPingText(claimed) {
  try {
    // Intentionally NO conversation history / memories here. Passing recent
    // chat made the model continue the prior topic instead of the reminder.
    const text = await withTimeout(
      composeReply(
        { type: "reminder_fire", title: claimed.title },
        "",
        [],
        [],
        null,
        null,
        claimed.chat_id,
      ),
      REMINDER_CALL_TIMEOUT_MS,
      "composeReply(reminder_fire)",
    );

    const bubbles = splitIntoBubbles(text);
    if (
      bubbles.length > 0 &&
      reminderPingMatchesTitle(bubbles.join(" "), claimed.title)
    ) {
      return { bubbles, fromLlm: true };
    }

    if (bubbles.length > 0) {
      console.warn(
        "Reminder ping drifted off-title, using fallback:",
        claimed.title,
        "→",
        bubbles.join(" | "),
      );
    }
  } catch (err) {
    console.error(
      "Reminder ping compose failed, using fallback:",
      claimed.title,
      err.message,
    );
    track("error_occurred", claimed.chat_id, {
      where: "reminder_compose",
      message: err.message,
    });
  }

  return { bubbles: [fallbackReminderText(claimed.title)], fromLlm: false };
}

async function sendDueReminder(reminder) {
  const claimed = await claimReminder(reminder.id);
  if (!claimed) return;

  const { bubbles, fromLlm } = await composeReminderPingText(claimed);

  try {
    let lastSent = null;
    for (let i = 0; i < bubbles.length; i++) {
      lastSent = await withTimeout(
        telegram.sendMessage(claimed.chat_id, bubbles[i]),
        REMINDER_CALL_TIMEOUT_MS,
        "telegram.sendMessage",
      );
      if (i < bubbles.length - 1) await sleep(300);
    }

    if (!lastSent?.message_id) {
      throw new Error("Telegram did not confirm the message");
    }

    console.log(
      "Reminder sent:",
      claimed.title,
      fromLlm ? "" : "(fallback text)",
    );
    track("reminder_delivered", claimed.chat_id, {
      title: claimed.title,
      fallback: !fromLlm,
    });
  } catch (err) {
    // Only release if Telegram itself failed. If we already switched to the
    // plain fallback and Telegram still can't deliver, keep the row for the
    // next cron cycle so the user isn't lost forever.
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
let processingStartedAt = 0;

// If a previous tick has been "running" for longer than this, assume it's
// wedged (hung fetch, blocked promise, etc.) and force-unlock so future
// ticks can fire. Without this, one hang = every future reminder is late
// until the process is restarted — exactly the "delayed by hours" symptom.
const PROCESSING_STALL_MS = 3 * 60 * 1000;

async function checkDueReminders() {
  if (processing) {
    if (Date.now() - processingStartedAt > PROCESSING_STALL_MS) {
      console.warn(
        "Scheduler tick appears wedged for",
        Math.round((Date.now() - processingStartedAt) / 1000),
        "s — force-unlocking",
      );
      processing = false;
    } else {
      return;
    }
  }
  processing = true;
  processingStartedAt = Date.now();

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
