import dotenv from "dotenv";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { track } from "./lib/posthog.js";
import { getCurrentCity } from "./lib/session.js";
import { getUserTimezone } from "./supabase.js";

dotenv.config();

// brain/brain.md is the single source of truth for Elio's personality.
// Routing and getChatReply both load it via SYSTEM_PROMPT at startup.
const __dirname = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT = readFileSync(
  join(__dirname, "brain/brain.md"),
  "utf-8",
).trim();

const API_URL = "https://openrouter.ai/api/v1/chat/completions";
const MODEL =
  process.env.OPENROUTER_MODEL || "google/gemini-2.5-flash";
const TIMEOUT_MS = 20000;

const PLAIN_TEXT_SUFFIX = `

CRITICAL OUTPUT FORMAT — HARD RULE:
Output ONLY the plain message text the user should read on Telegram. Never JSON. Never a code fence. Never keys like "type", "action", "reply". Never wrap in braces { }. If your first character would be "{", stop and start over with the actual message. Use "|" only to split bubbles. Nothing else about the reply's structure — just the words.`;

const LAST_RESORT_REPLY = "hey — something glitched on my end. try again?";

async function llmReply(messages, maxTokens = 350, trackingId = null) {
  // One primary attempt — a second full LLM round-trip only on soft failure /
  // truncated scrap (e.g. "ro" from a cut-off JSON reply), not on every call.
  const first = await callLlm(messages, maxTokens, 0.6, TIMEOUT_MS, false, trackingId);
  const reply = cleanReply(first.content);
  if (isUsableReply(reply) && !looksTruncatedOutput(reply, first.finishReason)) {
    return reply;
  }

  const retry = await callLlm(
    messages,
    Math.max(maxTokens, 450),
    0.3,
    TIMEOUT_MS,
    false,
    trackingId,
  );
  const retryReply = cleanReply(retry.content);
  if (isUsableReply(retryReply) && !looksTruncatedOutput(retryReply, retry.finishReason)) {
    return retryReply;
  }

  return LAST_RESORT_REPLY;
}

// Reject scraps like "ro" that come from a mid-word / mid-JSON cutoff.
function looksTruncatedOutput(reply, finishReason) {
  const t = String(reply || "").trim();
  if (!t) return true;
  if (finishReason === "length" && t.length < 40) return true;
  // Mid-word cutoffs: ends with a lonely lowercase stub that isn't a real short reply
  if (/^[a-z]{1,3}$/i.test(t) && !isAllowedShortReply(t)) return true;
  return false;
}

function isAllowedShortReply(text) {
  return /^(ok|k|kk|lol|lmao|fr|yep|yeah|yah|nah|nope|hmm|hm|aww|ugh|haha|hehe|same|true|fair|wow|oh|ay|ayo|bet|sure|idk|tbh|ngl|rip|damn|oof|wait|what|hey|hi|yo|sup|ty|np|dw)$/i.test(
    String(text || "").trim(),
  );
}

function isBareJsonShell(text) {
  const t = String(text || "").trim();
  return t === "{}" || /^\{\s*\}$/.test(t);
}

// Drop or fix broken assistant turns so they don't poison the next LLM call.
// If a past assistant reply was raw JSON (bug that used to leak into chat),
// we recover the human-readable "reply" and use that so the model doesn't
// mirror the bad format on its next turn.
function sanitizeHistory(history = []) {
  return history
    .map((msg) => {
      const content = String(msg.content || "").trim();
      if (!content) return null;
      if (isBareJsonShell(content)) return null;

      if (msg.role === "assistant" && looksLikeJsonReply(content)) {
        const recovered = recoverReplyFromJsonLike(content);
        if (recovered && isUsableReply(recovered)) {
          return { role: msg.role, content: recovered };
        }
        return null;
      }

      // Don't let truncated scraps ("ro") poison the next turn.
      if (msg.role === "assistant" && !isUsableReply(content)) return null;

      return msg;
    })
    .filter(Boolean);
}

function looksLikeJsonReply(text) {
  const t = String(text || "").trim();
  if (!t.startsWith("{") && !t.startsWith("```")) return false;
  return (
    /"type"\s*:/i.test(t) ||
    /"action"\s*:/i.test(t) ||
    /"reply"\s*:/i.test(t) ||
    /"response"\s*:/i.test(t)
  );
}

// Extract the "reply" (or equivalent) value even if the JSON is truncated,
// pretty-printed across lines, or wrapped in a ``` fence. Handles the exact
// classes of bug seen: {"type":"chat","reply":"oh...   (no closing brace),
// multi-line pretty JSON split into bubbles, ```json fenced blobs, etc.
// IMPORTANT: if the JSON was cut mid-string (e.g. "reply":"ro), do NOT return
// the stub — returning "ro" is worse than failing and retrying.
function recoverReplyFromJsonLike(raw) {
  const stripped = String(raw || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");

  const replyFieldClosed = /"(?:reply|response|message|text)"\s*:\s*"(?:[^"\\]|\\.)*"/i.test(
    stripped,
  );
  const jsonClosed =
    stripped.endsWith("}") &&
    (stripped.match(/\{/g) || []).length <= (stripped.match(/\}/g) || []).length;

  const balanced = closeUnclosedJson(stripped);
  if (balanced) {
    try {
      const obj = JSON.parse(balanced);
      const extracted = extractReplyFromJsonObject(obj);
      if (extracted) {
        // Truncated JSON that only captured a few chars of the reply → scrap.
        if (!replyFieldClosed && extracted.trim().length < 24) return null;
        if (!jsonClosed && extracted.trim().length < 16) return null;
        return extracted;
      }
    } catch {
      // fall through to regex extract
    }
  }

  const match = stripped.match(
    /"(?:reply|response|message|text)"\s*:\s*"((?:[^"\\]|\\.)*?)(?:"|$)/i,
  );
  if (match) {
    let recovered;
    try {
      recovered = JSON.parse(`"${match[1]}"`);
    } catch {
      recovered = match[1].replace(/\\n/g, "\n").replace(/\\"/g, '"');
    }
    if (!replyFieldClosed && String(recovered).trim().length < 24) return null;
    return recovered;
  }

  return null;
}

function closeUnclosedJson(text) {
  const t = String(text || "").trim();
  if (!t.startsWith("{")) return null;
  let open = 0;
  let close = 0;
  let inString = false;
  let escape = false;
  for (const ch of t) {
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") open++;
    else if (ch === "}") close++;
  }
  const missing = open - close;
  if (missing <= 0 && !inString) return t;
  let padded = t;
  if (inString) padded += '"';
  padded += "}".repeat(Math.max(0, missing));
  return padded;
}

function extractReplyFromJsonObject(obj) {
  if (!obj || typeof obj !== "object") return null;
  const text =
    obj.reply ?? obj.response ?? obj.message ?? obj.text ?? null;
  if (!text) return null;
  const trimmed = String(text).trim();
  return trimmed && !isBareJsonShell(trimmed) ? trimmed : null;
}

function normalizeBubbleSeparators(text) {
  return String(text || "")
    .trim()
    .replace(/\|{2,}/g, "|");
}

export function splitIntoBubbles(reply) {
  if (!isUsableReply(reply)) return [];

  return normalizeBubbleSeparators(String(reply))
    .split("|")
    .map((b) => b.trim())
    .filter((b) => b && (b.length > 3 || isAllowedShortReply(b)));
}

function tryExtractJsonReply(stripped) {
  if (!/^\{[\s\S]*\}$/.test(stripped)) return null;
  try {
    return extractReplyFromJsonObject(JSON.parse(stripped));
  } catch {
    return null;
  }
}

// Remove lines the LLM sometimes adds that shouldn't appear in replies.
// Joins multiple lines into bubbles separated by |.
function cleanReply(raw) {
  const stripped = String(raw || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");

  if (isBareJsonShell(stripped)) return "";

  // First: if this reply is JSON-shaped in ANY way (complete, truncated,
  // pretty-printed across lines, or fenced), always try to recover the
  // reply value before falling through to line-splitting — otherwise the
  // raw braces + newlines end up rendered as separate Telegram bubbles.
  if (looksLikeJsonReply(stripped)) {
    const recovered = recoverReplyFromJsonLike(stripped);
    if (recovered) return cleanReply(recovered);
    return "";
  }

  const jsonReply = tryExtractJsonReply(stripped);
  if (jsonReply) {
    return cleanReply(jsonReply);
  }

  if (/^REMINDER:\s*.+\s*\|\s*.+$/i.test(stripped)) {
    return "";
  }

  // Other JSON blobs with no extractable reply.
  if (/^\{[\s\S]*\}$/.test(stripped)) {
    try {
      JSON.parse(stripped);
      return "";
    } catch {
      // not JSON — continue
    }
  }

  const lines = stripped
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (/^\[(GOOD|BAD)\]/i.test(line)) return false;
      if (/^(style|situation|user|reply):/i.test(line)) return false;
      if (/^elio bubble/i.test(line)) return false;
      if (/^##\s/.test(line)) return false;
      return true;
    });

  if (lines.length === 0) return "";
  if (lines.length === 1) return normalizeBubbleSeparators(lines[0]);
  return normalizeBubbleSeparators(lines.join(" | "));
}

function isValidIanaTimezone(tz) {
  if (!tz || typeof tz !== "string") return false;
  try {
    Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

// Prefer the user's saved timezone. Fall back to Asia/Kolkata (main audience)
// rather than UTC — UTC made "current date?" wrong for evenings in India
// (and any stale UTC label also drifted vs local calendar).
async function resolveReplyTimezone(chatId) {
  if (chatId) {
    try {
      const tz = await getUserTimezone(chatId);
      if (isValidIanaTimezone(tz)) return tz;
    } catch (err) {
      console.error("Timezone lookup failed:", err.message);
    }
  }
  const fallback = process.env.DEFAULT_TIMEZONE || "Asia/Kolkata";
  return isValidIanaTimezone(fallback) ? fallback : "Asia/Kolkata";
}

function todayLabel(timezone = "Asia/Kolkata") {
  const tz = isValidIanaTimezone(timezone) ? timezone : "Asia/Kolkata";
  return new Date().toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: tz,
  });
}

function nowTimeLabel(timezone = "Asia/Kolkata") {
  const tz = isValidIanaTimezone(timezone) ? timezone : "Asia/Kolkata";
  return new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: tz,
  });
}

function appendContextToSystem(
  systemContent,
  {
    memories = [],
    conversationSummary = null,
    userName = null,
    currentCity = null,
    timezone = null,
  } = {},
) {
  let content = systemContent;

  const tz = isValidIanaTimezone(timezone) ? timezone : "Asia/Kolkata";
  const today = todayLabel(tz);
  const nowTime = nowTimeLabel(tz);

  // HARD source of truth — models otherwise invent/guess clock time or reuse
  // an old date from chat history.
  content += `\n\nCURRENT DATE (source of truth — timezone ${tz}): ${today}.
CURRENT TIME (source of truth — timezone ${tz}): ${nowTime}.
When the user asks for today / current date / tomorrow / what day / current time / what time is it, answer ONLY from these lines. Ignore any other date or time in chat history, memory, or summary. "Tomorrow" = the next calendar day after ${today}. Do not invent, round, or shift the clock — use the exact time above.`;

  if (userName) {
    content += `\n\nThe user's name is ${userName}. You know it — never ask again, never say you don't know it. But do NOT sprinkle it into replies. Real friends almost never say each other's name in casual texting. Use it only when it genuinely lands: a warm greeting after a long gap, a moment of real care or concern, or gentle emphasis on something serious. Default: no name at all. If you catch yourself opening or ending a bubble with their name for no reason, drop it.`;
  }

  // Current-conversation city always outranks stored memory. If the user just
  // confirmed "bangalore" here, "here"/"my city" means bangalore — never a
  // city that a stale memory happens to mention.
  if (currentCity) {
    content += `\n\nThe user's current city (just confirmed in THIS conversation) is ${currentCity}. When they say "here", "my city", "my area", or "this weekend" without another location, they mean ${currentCity}. Always prefer this over any city that appears in stored memories or older messages.`;
  }

  if (conversationSummary) {
    content += `\n\nEarlier conversation (compressed summary — not the latest messages):\n${conversationSummary}`;
  }

  if (memories.length > 0) {
    const memoryList = memories.map((item) => `- ${item}`).join("\n");
    content += `\n\nThings you remember about this user:\n${memoryList}`;
  }

  return content;
}

export async function summarizeConversation(
  existingSummary,
  messages,
  trackingId = null,
) {
  if (!messages?.length) return existingSummary?.trim() || null;

  const lines = messages
    .map((m) => `${m.role}: ${String(m.content || "").trim()}`)
    .join("\n");

  const prompt = `Summarize the key facts, topics, and emotional context from this conversation chunk in 2-3 sentences, merging with the existing summary below if relevant.

Existing summary:
${existingSummary?.trim() || "(none)"}

New messages to summarize:
${lines}`;

  const raw = await callLlm(
    [{ role: "user", content: prompt }],
    150,
    0.2,
    TIMEOUT_MS,
    false,
    trackingId,
  );

  const summary = cleanReply(raw.content);
  return summary || existingSummary?.trim() || null;
}

export async function getChatReply(
  userMessage,
  history = [],
  memories = [],
  conversationSummary = null,
  userName = null,
  trackingId = null,
) {
  const timezone = await resolveReplyTimezone(trackingId);
  const systemContent = appendContextToSystem(SYSTEM_PROMPT + PLAIN_TEXT_SUFFIX, {
    memories,
    conversationSummary,
    userName,
    currentCity: getCurrentCity(trackingId),
    timezone,
  });

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
    { role: "user", content: userMessage },
  ];

  return llmReply(messages, 350, trackingId);
}

function describeEvent(event) {
  switch (event.type) {
    case "name_unknown":
      return "The user asked what their name is and you genuinely don't know yet. Ask naturally, the way a friend would when meeting someone — curious and warm. Never say 'I don't have that information' or anything robotic.";
    case "name_known":
      return `The user asked what their name is. Their name is ${event.name}. Tell them naturally.`;
    case "welcome_new":
      return `A new user just sent /start.${event.name ? ` You might call them ${event.name}.` : ""} Introduce yourself as Elio, their personal AI companion in Telegram. Mention briefly that you work with text for now (voice notes coming soon). Warm and short.`;
    case "welcome_return":
      return `A returning user sent /start.${event.name ? ` Their name is ${event.name}.` : ""} Welcome them back naturally.`;
    case "voice_unsupported":
      return "The user sent a voice message. You can't process voice yet — ask them to type it out. Friendly, not robotic.";
    case "photo_unsupported":
      return "The user sent a photo. You can't see images yet — ask them to describe it in text.";
    case "video_unsupported":
      return "The user sent a video or GIF. You can't watch it yet — ask them to tell you about it in text.";
    case "file_unsupported":
      return "The user sent a file. You can't open files yet — ask them to paste the text.";
    case "error_generic":
      return "Something went wrong on your end (a technical glitch). Apologize briefly and ask them to try again. Don't be overly dramatic.";
    case "timezone_needed":
      return `The user wants a reminder but you don't know their timezone yet. Task: "${event.title}". Time they said: "${event.timePhrase}". Ask what city or country they're in so you get reminder times right.`;
    case "timezone_ambiguous_city":
      return `They gave a country with multiple timezones (${event.country}). Ask which city they're in.`;
    case "timezone_invalid":
      return event.hadCountryHint
        ? "You couldn't find that city. Ask them to try again."
        : "You couldn't find that place. Ask for a city or country name.";
    case "timezone_saved_reminder_set":
      return `Their timezone is now saved (${event.timezone}). You also set a reminder: "${event.title}" at ${event.when}. Confirm both naturally. Use the exact date/time in "${event.when}" — do not change today to tomorrow or vice versa. React to what the reminder is ABOUT (warm events → warmth + one curious friend question; heavy → gentle; routine → plain confirm only).`;
    case "timezone_saved_reminder_pending":
      return `Their timezone is now saved (${event.timezone}). You still need to clarify the reminder time (see next part). ${describeEvent(event.next)}`;
    case "reminder_time_needed":
      return `The user wants a reminder but only gave a day, no time. Task: "${event.title}". Ask what time that day they want to be reminded. Do NOT invent a time or confirm the reminder yet.`;
    case "reminder_time_ambiguous":
      return `The time "${event.timeStr}" could mean morning or night. Ask which they meant.`;
    case "reminder_time_past":
      return "The time they gave has already passed. Ask when they'd like the reminder instead.";
    case "reminder_time_invalid":
      return "You couldn't parse the time they gave. Ask them to say it again clearly.";
    case "reminder_time_still_ambiguous":
      return "You still aren't sure if they meant morning or night. Ask again simply.";
    case "reminder_saved":
      return `You set a reminder: "${event.title}" at ${event.when}. Confirm it naturally and include the exact time from "${event.when}" so they can verify — do not change the date.

Also react to WHAT the reminder is about, the way a real friend would — not just a scheduling bot:
- Happy/warm (birthday, anniversary, celebration, date, festival): genuine warmth + one curious follow-up (gift ideas, what they're planning, special food, "wish them from me"). Example vibe: "aww tell her i said happy birthday|got you for 10:44|what are you getting her"
- Heavy (funeral, breakup, surgery, exam stress): gentle acknowledgment first, then the confirm — no curious chatter
- Routine (gym, water, trash, call, stop working): plain confirm only — don't manufacture feeling or ask filler questions

Never open with a bare "got it." Keep it to 2-3 short bubbles max.`;
    case "reminder_save_failed":
      return "The reminder did NOT get saved — something went wrong on your end. Tell them honestly it didn't work and to try again in a moment. Do NOT say 'all set' or 'i'll ping you'.";
    case "reminder_update_failed":
      return "They asked to change or bump their reminder (e.g. to 'now' or a new time), but nothing actually updated — either there's no pending reminder to change, or the time they gave couldn't be understood. Tell them honestly it didn't work and ask them to give a clear day/time. Do NOT say it's done, sent, or confirm any change.";
    case "reminder_cancelled":
      return `You cancelled their reminder: "${event.title}". Confirm it's gone — brief and natural. Do NOT set a new reminder.`;
    case "reminder_cancelled_multi":
      return `You cancelled these reminders: ${event.titles.map((t) => `"${t}"`).join(", ")}. Confirm they're all gone — brief and natural. Only mention these exact ones. Do NOT set any new reminder.`;
    case "reminder_cancel_none":
      return "They asked to cancel a reminder but you don't have a matching active one. Tell them naturally — nothing to cancel.";
    case "reminder_cancel_ambiguous":
      return `They want to cancel a reminder but have several active: ${event.items.map((i) => `"${i.title}" at ${i.when}`).join("; ")}. Ask which one to cancel — do NOT guess or cancel any.`;
    case "reminder_cancel_failed":
      return "They asked to cancel a reminder but something went wrong on your end and it did NOT get cancelled. Tell them honestly it didn't work and to try again in a moment. Do NOT say it's cancelled.";
    case "reminder_parse_failed":
      return "You couldn't figure out their reminder request. Ask them to say it again.";
    case "reminder_fire":
      return `HARD RULE — this is a scheduled REMINDER PING, not a chat reply.

Remind them about exactly this task: "${event.title}".
- Your whole message must be about that task and nothing else.
- Do NOT continue, reference, or answer any earlier conversation topic (gifts, watches, college, jokes, etc.).
- Do NOT invent a new subject.
- 1-2 short bubbles, warm and natural — like tapping someone on the shoulder about this one thing.
Examples of the right vibe: "hey — drink water time" / "water break — go hydrate" / "ping: call mom".
Wrong: anything about a previous chat that isn't this task.`;
    case "reminder_status":
      return `User asks about their pending reminders. Active: ${event.items.map((i) => `"${i.title}" at ${i.when}`).join("; ")}. Tell them clearly and naturally.`;
    case "reminder_status_empty":
      return "User asks about reminders but they have none pending. Tell them naturally.";
    case "search_location_needed":
      return `User wants live info (${event.topic || "weather"}) but didn't say which city or place. Ask which city — one short line, naturally. Do NOT pretend you looked it up.`;
    case "search_failed":
      return "A web search failed (weather/live info). Say you couldn't pull it up right now and they can try again in a moment — brief, not robotic.";
    case "routing_unclear":
      return "You didn't quite understand their message. Ask them to rephrase or respond naturally to what you can gather.";
    case "help_command":
      return "The user sent /help. Explain what you can do: chat, reminders (with a specific time), web search for live info, and that you remember things about them. Give a few example things to say. Mention /about.";
    case "about_command":
      return "The user sent /about. Explain who you are — Elio, personal AI companion in Telegram, not a generic chatbot. Mention reminders, memory, search, friendly tone. Note you're in beta.";
    case "pending_timezone_retry":
      return "You're still waiting for their city or country for timezone. Ask again naturally.";
    case "pending_reminder_retry":
      return "You're still waiting for them to clarify the reminder time. Ask again naturally.";
    default:
      return "Respond naturally to the user based on the conversation.";
  }
}

export async function composeReply(
  event,
  userMessage = "",
  history = [],
  memories = [],
  conversationSummary = null,
  userName = null,
  trackingId = null,
) {
  let systemContent = `${SYSTEM_PROMPT}${PLAIN_TEXT_SUFFIX}\n\nSituation — write a natural reply for this (word it fresh each time, stay in character):\n${describeEvent(event)}`;
  const timezone = await resolveReplyTimezone(trackingId);
  systemContent = appendContextToSystem(systemContent, {
    memories,
    conversationSummary,
    userName,
    currentCity: getCurrentCity(trackingId),
    timezone,
  });

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
  ];

  if (userMessage.trim()) {
    messages.push({ role: "user", content: userMessage });
  } else {
    messages.push({
      role: "user",
      content: "Write your reply for the situation above.",
    });
  }

  return llmReply(messages, 350, trackingId);
}

export async function decideMessage(
  userMessage,
  history = [],
  memories = [],
  conversationSummary = null,
  userName = null,
  trackingId = null,
) {
  let systemContent = buildRoutingPrompt();
  const timezone = await resolveReplyTimezone(trackingId);
  systemContent = appendContextToSystem(systemContent, {
    memories,
    conversationSummary,
    userName,
    currentCity: getCurrentCity(trackingId),
    timezone,
  });

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
    { role: "user", content: userMessage },
  ];

  let raw = await callLlm(messages, 600, 0.3, TIMEOUT_MS, true, trackingId);
  let decision = normalizeDecision(raw.content);

  if (isSoftFallback(decision)) {
    raw = await callLlm(messages, 600, 0.2, TIMEOUT_MS, true, trackingId);
    decision = normalizeDecision(raw.content);
  }

  if (decision.type === "needs_compose") {
    return chatDecision(
      userMessage,
      history,
      memories,
      conversationSummary,
      userName,
      trackingId,
    );
  }

  if (decision.type === "multi") {
    return decision;
  }

  if (
    decision.type === "reminder" &&
    (decision.invalid || !hasSpecificTimePhrase(decision.time_phrase))
  ) {
    return chatDecision(
      userMessage,
      history,
      memories,
      conversationSummary,
      userName,
      trackingId,
    );
  }

  return decision;
}

function hasSpecificTimePhrase(phrase) {
  if (!phrase?.trim()) return false;

  const p = phrase.trim().toLowerCase();

  if (
    /\b(in\s+\d+|tomorrow|tonight|today|next\s+\w+|this\s+(morning|evening|afternoon|week|month))\b/.test(
      p,
    )
  ) {
    return true;
  }

  if (/\b(morning|night|evening|noon|midnight)\b/.test(p)) return true;
  if (
    /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(p)
  ) {
    return true;
  }
  if (/\bnight before\b/.test(p)) return true;
  if (/\d{1,2}(:\d{2})?\s*(am|pm)\b/.test(p)) return true;
  if (/\d{1,2}(am|pm)\b/.test(p)) return true;

  // Bare clock times — 9:59, 8:9, 8;09, or hour-only 8.
  if (/\b\d{1,2}(?:[:;,.\u00B7]\d{1,2})?\b/.test(p)) return true;

  return false;
}

async function chatDecision(
  userMessage,
  history,
  memories,
  conversationSummary = null,
  userName = null,
  trackingId = null,
) {
  return {
    type: "chat",
    reply: await getChatReply(
      userMessage,
      history,
      memories,
      conversationSummary,
      userName,
      trackingId,
    ),
  };
}

const ROUTING_RULES = `Routing task — output ONE JSON object only. No markdown or prose outside the JSON.

For chat and ask: write the "reply" field using the full personality defined below — voice, emotional core, memory usage, endings, boundaries, and all examples. Do not use a thinner or generic tone.

chat → {"type":"chat","reply":"..."}
ask → {"type":"ask","reply":"..."} (one question only, same full personality)
multi → {"type":"multi","actions":[...]} — user combines TWO OR MORE requests in one message. Each item in actions is a full reminder/search/chat/ask object (same shapes as above). Process in order. Use when they ask for a reminder AND something else (weather, a question, etc.) in the same message.
reminder → {"type":"reminder","title":"task only","time_phrase":"user's time words exactly"} — NO reply field. Backend saves the reminder and generates confirmation.
reminder_update → {"type":"reminder_update","title":"task only","time_phrase":"optional — only when user fixes the date or time (e.g. today vs tomorrow)","reply":"..."} — user is fixing a reminder they JUST set. Use time_phrase when they correct when (today/tomorrow/time). Title-only fixes (mom→dad) omit time_phrase. Include reply confirming the change.
reminder_cancel → {"type":"reminder_cancel","title":"task to cancel","reply":"..."} — user explicitly wants to DROP a reminder they already have (today, tomorrow, any future time). Works in ANY language — you must detect cancel/forget intent yourself. ALWAYS put the task in "title": read it from what they said or from the conversation (e.g. they just set "call mom" then say "cancel it" → title is "call mom"). Backend only cancels when title matches an active reminder, or when they have exactly one active reminder and say "cancel it". Do NOT use reminder_update.
Cancel MULTIPLE / ALL: if they say "cancel both", "cancel all", "cancel the reminders", or (after you asked which one) reply "both"/"all", still use reminder_cancel and set "title" to "" (empty). The backend cancels every active reminder and writes the confirmation — keep your "reply" generic ("done, cleared those for you") and do NOT list specific tasks, since the backend decides exactly which were removed.
search → {"type":"search","query":"..."} (live info only: weather, news, scores, prices)

Weather/live info WITHOUT a city or place → chat, ask which city naturally. Do NOT use search until you have a location.
Weather WITH a place → search, e.g. {"type":"search","query":"weather tomorrow Bangalore"}
If user already asked weather and you asked which city, their next message with just a place name is handled by the backend — you don't need to search-route that reply.

Location priority for "here" / "my city" / "my area" / vague location words in searches:
1. FIRST use the "current city (just confirmed in THIS conversation)" fact above, if present. Always use that exact city name in the search query.
2. If that fact is not present, use the most recent city the user mentioned in the RECENT conversation history (not the compressed summary, not stored memories).
3. If both are absent, chat-route and ask which city — never guess from stored memories.
Stored memories or the compressed summary about a city are ONLY a fallback when the current conversation says nothing about location. A city in stored memory that CONFLICTS with the current-city fact must be ignored.

Scheduled ping detection — use reminder type for ANY phrasing where the user wants a ping at a specific time. Examples (all → reminder, NOT chat):
- "remind me at 9:22 to call mom"
- "at 5pm call dad"
- "ping me in 20 min about the meeting"
- "don't let me forget to take meds at 8am"
- "9:22 call mom" / "tomorrow at 9 call john"

Reminder with a day/relative date but NO clock time ("remind me tomorrow to send the audit", "remind me friday to pay rent", "remind me tonight to call") → STILL a reminder. Set time_phrase to the day words exactly ("tomorrow", "friday", "tonight"). The backend then asks the user for the exact time — do NOT reply "noted"/"okay" in chat and do NOT invent a time.

NOT a reminder (use chat): a task with NO time AND NO day at all — "i need to finish my assignment", "don't forget about X" with no when.
"remind me to call mom" with no time and no day at all — chat, ask when.
Multi-intent examples:
- "remind me to pay rent on Friday and what's the weather that day" → {"type":"multi","actions":[{"type":"reminder","title":"pay rent","time_phrase":"Friday"},{"type":"chat","reply":"..."}]} — use chat for weather too far out or general; use search only for live near-term forecast with a place.
- "flying to Bangalore next Friday, remind me the night before to pack, what's the weather usually like there" → {"type":"multi","actions":[{"type":"reminder","title":"pack","time_phrase":"night before next Friday"},{"type":"chat","reply":"..."}]} — typical climate = chat; include city from their message.
reminder_update: user corrects a reminder from the last few messages — NOT a brand-new reminder.
reminder_cancel: user explicitly withdraws a reminder — NOT a title change, NOT a new reminder. Detect cancel/forget intent in whatever language they use. Extract which task into "title" from their words or recent messages.

CRITICAL — never fake a reminder in chat:
- If the user wants a ping, you MUST output type "reminder" — even when they gave a day but no clock time (route it with time_phrase set to the day). NEVER output type "chat" with "noted", "done, i'll ping you", "got it, i'll remind you", etc. — that does NOT save the reminder.
- The confirmation message is sent by the backend after save. Your job in routing is only to classify and extract title + time_phrase.

Priority: reminder_cancel > reminder_update > multi > reminder > search > chat. Greetings = chat, not ask.
If they set a reminder then immediately say to cancel/forget it (even in one debounced message with newlines), use reminder_cancel with the task in "title" — not reminder or reminder_update.
Never cancel unless the user clearly wants to — normal chat about future plans is NOT reminder_cancel.

Low-effort acknowledgments (any short flat reply — k, ok, hmm, mm, yeah, yha, lol, 👍, etc.) → chat, NEVER ask. They're not asking you anything. Reply in 1–5 words when you can; one short sentence max. No follow-up questions unless the thread is clearly mid-conversation and stuck. No paragraphs, no recap, no "anything else?" — match their energy.

CRITICAL — routing format overrides the "reply with message text only" rule in personality:
- Your entire response must be ONE valid JSON object. No plain text outside JSON.
- Put elio's personality in the "reply" field for chat/ask/reminder_update/reminder_cancel only — never output {} or an empty object.
- Example chat: {"type":"chat","reply":"hey | what's up"}
- Example reminder: {"type":"reminder","title":"call mom","time_phrase":"9:22"}`;

function buildRoutingPrompt() {
  return `${ROUTING_RULES}\n\n---\n\nPersonality — use all of this for the "reply" field in chat/ask JSON:\n\n${SYSTEM_PROMPT}`;
}

function isSoftFallback(decision) {
  return decision.type === "needs_compose";
}

function normalizeAction(parsed) {
  if (!parsed || typeof parsed !== "object") return null;

  // Newer prompt drafts used "action" instead of "type". Accept both so a
  // mismatched brain.md can't silently break routing.
  if (!parsed.type && parsed.action) {
    const action = String(parsed.action).trim().toLowerCase();
    const mapped =
      action === "remind"
        ? "reminder"
        : action === "ask_clarification"
          ? "ask"
          : action === "memory_save"
            ? "chat"
            : action;
    parsed = { ...parsed, type: mapped };
    if (mapped === "reminder") {
      parsed.title =
        parsed.title ||
        parsed.reminder_topic ||
        parsed.metadata?.reminder_topic ||
        "";
      parsed.time_phrase =
        parsed.time_phrase ||
        parsed.reminder_time ||
        parsed.metadata?.reminder_time ||
        "";
    }
    if (mapped === "search") {
      parsed.query =
        parsed.query ||
        parsed.search_query ||
        parsed.metadata?.search_query ||
        "";
    }
  }

  if (!parsed.type) return null;

  if (parsed.type === "ask") {
    const reply = chatReplyFromParsed(parsed);
    if (!reply || isBareJsonShell(reply)) return null;
    return { type: "ask", reply };
  }

  if (parsed.type === "chat") {
    const reminderInReply = String(
      parsed.reply || parsed.response || "",
    ).match(/REMINDER:\s*(.+?)\s*\|\s*(.+)/i);
    if (reminderInReply) {
      return {
        type: "reminder",
        title: reminderInReply[1].trim(),
        time_phrase: reminderInReply[2].trim(),
      };
    }

    const reply = chatReplyFromParsed(parsed);
    if (!reply || isBareJsonShell(reply)) return null;
    return { type: "chat", reply };
  }

  if (parsed.type === "reminder") {
    const title = String(parsed.title || "").trim();
    const timePhrase = String(
      parsed.time_phrase || parsed.timePhrase || "",
    ).trim();

    if (!title || !timePhrase) {
      return { type: "reminder", invalid: true };
    }

    return { type: "reminder", title, time_phrase: timePhrase };
  }

  if (parsed.type === "reminder_cancel") {
    const title = String(parsed.title || "").trim() || null;
    const reply = chatReplyFromParsed(parsed);
    return { type: "reminder_cancel", title, reply: reply || null };
  }

  if (parsed.type === "reminder_update") {
    const title = String(parsed.title || "").trim();
    if (!title) return null;

    const timePhrase = String(
      parsed.time_phrase || parsed.timePhrase || "",
    ).trim();
    const reply = chatReplyFromParsed(parsed);
    return {
      type: "reminder_update",
      title,
      time_phrase: timePhrase || null,
      reply: reply || null,
    };
  }

  if (parsed.type === "search" && parsed.query) {
    return { type: "search", query: String(parsed.query).trim() };
  }

  return null;
}

function normalizeDecision(raw) {
  const reminderMatch = raw.match(/REMINDER:\s*(.+?)\s*\|\s*(.+)/i);
  if (reminderMatch) {
    return {
      type: "reminder",
      title: reminderMatch[1].trim(),
      time_phrase: reminderMatch[2].trim(),
    };
  }

  if (isBareJsonShell(raw)) {
    return { type: "needs_compose" };
  }

  const parsed = parseJsonFromReply(raw);

  if (parsed && Object.keys(parsed).length === 0) {
    return { type: "needs_compose" };
  }

  // Same "action" → "type" bridge as normalizeAction, for top-level decisions.
  if (parsed && !parsed.type && parsed.action) {
    const action = String(parsed.action).trim().toLowerCase();
    const mapped =
      action === "remind"
        ? "reminder"
        : action === "ask_clarification"
          ? "ask"
          : action === "memory_save"
            ? "chat"
            : action;
    parsed.type = mapped;
    if (mapped === "reminder") {
      parsed.title =
        parsed.title ||
        parsed.reminder_topic ||
        parsed.metadata?.reminder_topic ||
        "";
      parsed.time_phrase =
        parsed.time_phrase ||
        parsed.reminder_time ||
        parsed.metadata?.reminder_time ||
        "";
    }
    if (mapped === "search") {
      parsed.query =
        parsed.query ||
        parsed.search_query ||
        parsed.metadata?.search_query ||
        "";
    }
  }

  if (parsed && !parsed.type) {
    const loose = chatReplyFromParsed(parsed);
    if (loose && !isBareJsonShell(loose)) {
      return { type: "chat", reply: loose };
    }
    return { type: "needs_compose" };
  }

  if (!parsed?.type) {
    const reply = cleanReply(raw);
    if (reply && !isBareJsonShell(reply)) {
      return { type: "chat", reply };
    }
    return { type: "needs_compose" };
  }

  if (parsed.type === "multi") {
    const rawActions = parsed.actions || parsed.steps || [];
    if (!Array.isArray(rawActions)) {
      return { type: "needs_compose" };
    }

    const actions = rawActions
      .map((action) => normalizeAction(action))
      .filter(Boolean);

    if (actions.length === 0) {
      return { type: "needs_compose" };
    }

    if (actions.length === 1) return actions[0];
    return { type: "multi", actions };
  }

  const single = normalizeAction(parsed);
  if (single) return single;

  return { type: "needs_compose" };
}

function chatReplyFromParsed(parsed) {
  if (!parsed) return null;

  const raw =
    parsed.reply ?? parsed.response ?? parsed.message ?? parsed.text ?? null;
  if (raw == null || raw === "") return null;

  const trimmed = String(raw).trim();
  if (/^(null|\[null\]|undefined)$/i.test(trimmed)) return null;

  const reply = cleanReply(trimmed);
  return reply || trimmed;
}

export function isUsableReply(reply) {
  if (reply == null) return false;
  const t = String(reply).trim();
  if (!t) return false;
  if (/^(null|\[null\]|undefined)$/i.test(t)) return false;

  // Drop truncated scraps ("ro", "th", "a") — real short replies are allowlisted.
  const bubbles = t.split("|").map((b) => b.trim()).filter(Boolean);
  if (bubbles.length === 0) return false;
  if (bubbles.every((b) => b.length <= 3 && !isAllowedShortReply(b))) return false;
  if (bubbles.length === 1 && bubbles[0].length <= 2 && !isAllowedShortReply(bubbles[0])) {
    return false;
  }
  return true;
}

export async function getChatReplyWithSearch(
  userMessage,
  history = [],
  memories = [],
  searchResults,
  conversationSummary = null,
  userName = null,
  trackingId = null,
) {
  // PLAIN_TEXT_SUFFIX is required here: brain.md / routing prompts may tell
  // the model to emit JSON, but search answers must be plain chat text. Without
  // this override the model often returns {"action":"search","reply":""} and
  // the user only sees the "something glitched" fallback.
  let systemContent = `${SYSTEM_PROMPT}${PLAIN_TEXT_SUFFIX}`;
  const timezone = await resolveReplyTimezone(trackingId);
  systemContent = appendContextToSystem(systemContent, {
    memories,
    conversationSummary,
    userName,
    currentCity: getCurrentCity(trackingId),
    timezone,
  });

  systemContent += `\nSearch results:
${searchResults}

Rules for this reply:
- Answer ONLY from the search results above. Do not invent scores, winners, dates, cities, or weather.
- If results conflict or don't clearly answer the question, say you're not sure / couldn't confirm — do not guess.
- Ignore betting tips, ads, and opinion fluff unless the user asked for that.
- Plain message text only — never JSON. Stay in Elio's style.`;

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
    { role: "user", content: userMessage },
  ];

  return llmReply(messages, 350, trackingId);
}

function parseJsonFromReply(raw) {
  if (!raw) return null;
  const text = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first === -1 || last === -1 || last < first) return null;

  const candidate = text.slice(first, last + 1);

  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

function withCachedSystemMessages(messages) {
  return messages.map((msg) => {
    if (msg.role !== "system" || Array.isArray(msg.content)) return msg;

    return {
      role: "system",
      content: [
        {
          type: "text",
          text: String(msg.content ?? ""),
          cache_control: { type: "ephemeral" },
        },
      ],
    };
  });
}

async function callLlm(
  messages,
  maxTokens = 150,
  temperature = 0.7,
  timeoutMs = TIMEOUT_MS,
  jsonMode = false,
  trackingId = null,
) {
  const apiKey = process.env.OPENROUTER_API_KEY;

  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is missing in .env");
  }

  const payload = {
    model: MODEL,
    messages: withCachedSystemMessages(messages),
    temperature,
    max_tokens: maxTokens,
  };

  if (jsonMode) {
    payload.response_format = { type: "json_object" };
  }

  const body = JSON.stringify(payload);

  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };

  for (let attempt = 1; attempt <= 3; attempt++) {
    let response;

    try {
      response = await fetch(API_URL, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err.name === "TimeoutError") {
        throw new Error("LLM API timed out — try again");
      }
      throw new Error(`LLM API unreachable (${err.message})`);
    }

    if (response.ok) {
      const data = await response.json();
      const message = data.choices?.[0]?.message;
      const usage = data.usage || {};
      const cacheRead =
        usage.cache_read_input_tokens ??
        usage.prompt_tokens_details?.cached_tokens ??
        0;
      const cacheWrite = usage.cache_creation_input_tokens ?? 0;

      if (trackingId) {
        track("llm_call", trackingId, {
          cached: cacheRead > 0,
          cache_read_tokens: cacheRead,
          cache_write_tokens: cacheWrite,
          prompt_tokens: usage.prompt_tokens ?? null,
          completion_tokens: usage.completion_tokens ?? null,
        });
      }

      return {
        content: message?.content || "",
        finishReason: data.choices?.[0]?.finish_reason || null,
      };
    }

    const error = await response.text();

    if (response.status === 429 && attempt < 3) {
      let waitMs = 2000;
      try {
        const err = JSON.parse(error);
        const secs = err?.error?.metadata?.retry_after_seconds;
        if (secs) waitMs = Math.ceil(secs * 1000) + 500;
      } catch {
        // use default wait
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }

    throw new Error(`LLM API error ${response.status}: ${error}`);
  }
}
