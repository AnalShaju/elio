import dotenv from "dotenv";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

dotenv.config();

// brain/brain.md is the single source of truth for Elio's personality.
// Routing and getChatReply both load it via SYSTEM_PROMPT at startup.
const __dirname = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT = readFileSync(
  join(__dirname, "brain/brain.md"),
  "utf-8",
).trim();

const API_URL = "https://openrouter.ai/api/v1/chat/completions";
// Chat/compose model — cheap for normal replies. Override with OPENROUTER_MODEL.
const MODEL = process.env.OPENROUTER_MODEL || "qwen/qwen-2.5-7b-instruct";
const FALLBACK_MODELS = [
  "meta-llama/llama-3.1-8b-instruct",
  "google/gemini-2.5-flash-lite",
];
// Routing model — stronger JSON classification. Override with OPENROUTER_ROUTING_MODEL.
const ROUTING_MODEL =
  process.env.OPENROUTER_ROUTING_MODEL || "google/gemini-2.5-flash-lite";
const ROUTING_FALLBACKS = [
  "meta-llama/llama-3.1-8b-instruct",
  "qwen/qwen-2.5-7b-instruct",
];
const TIMEOUT_MS = 30000;

const PLAIN_TEXT_SUFFIX =
  "\n\nOutput plain message text only — never JSON, never markdown headers.";

const LAST_RESORT_REPLY = "hey — something glitched on my end. try again?";

async function llmReply(messages, maxTokens = 250) {
  for (const temp of [0.7, 0.4]) {
    const raw = await callLlm(messages, maxTokens, temp);
    const reply = cleanReply(raw);
    if (isUsableReply(reply)) return reply;
  }
  return LAST_RESORT_REPLY;
}

function isBareJsonShell(text) {
  const t = String(text || "").trim();
  return t === "{}" || /^\{\s*\}$/.test(t);
}

// Drop broken assistant turns (e.g. "{}") so they don't poison the next LLM call.
function sanitizeHistory(history = []) {
  return history.filter((msg) => {
    const content = String(msg.content || "").trim();
    if (!content) return false;
    if (isBareJsonShell(content)) return false;
    return true;
  });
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
    .filter(Boolean);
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

  const jsonReply = tryExtractJsonReply(stripped);
  if (jsonReply) {
    return cleanReply(jsonReply);
  }

  // Routing JSON without a user-facing reply field — strip it.
  if (
    /^\{[\s\S]*"type"\s*:\s*"(reminder|search)"[\s\S]*\}$/i.test(stripped)
  ) {
    return "";
  }

  // chat/ask/reminder_update JSON — extract reply field if present.
  if (
    /^\{[\s\S]*"type"\s*:\s*"(chat|ask|reminder_update)"[\s\S]*\}$/i.test(
      stripped,
    )
  ) {
    const extracted = tryExtractJsonReply(stripped);
    if (extracted) return cleanReply(extracted);
    return "";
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

export async function getChatReply(userMessage, history = [], memories = []) {
  const apiKey = process.env.OPENROUTER_API_KEY;

  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is missing in .env");
  }

  let systemContent = SYSTEM_PROMPT + PLAIN_TEXT_SUFFIX;

  if (memories.length > 0) {
    const memoryList = memories.map((item) => `- ${item}`).join("\n");
    systemContent += `\n\nThings you remember about this user:\n${memoryList}`;
  }

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
    { role: "user", content: userMessage },
  ];

  return llmReply(messages, 250);
}

function describeEvent(event) {
  switch (event.type) {
    case "name_unknown":
      return "The user asked what their name is. You don't know their name yet. Tell them naturally.";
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
      return `Their timezone is now saved (${event.timezone}). You also set a reminder: "${event.title}" at ${event.when}. Confirm both naturally.`;
    case "timezone_saved_reminder_pending":
      return `Their timezone is now saved (${event.timezone}). You still need to clarify the reminder time (see next part). ${describeEvent(event.next)}`;
    case "reminder_time_ambiguous":
      return `The time "${event.timeStr}" could mean morning or night. Ask which they meant.`;
    case "reminder_time_past":
      return "The time they gave has already passed. Ask when they'd like the reminder instead.";
    case "reminder_time_invalid":
      return "You couldn't parse the time they gave. Ask them to say it again clearly.";
    case "reminder_time_still_ambiguous":
      return "You still aren't sure if they meant morning or night. Ask again simply.";
    case "reminder_saved":
      return `You set a reminder: "${event.title}" at ${event.when}. Confirm naturally — include the time so they can verify.`;
    case "reminder_parse_failed":
      return "You couldn't figure out their reminder request. Ask them to say it again.";
    case "reminder_fire":
      return `It's time — remind them to: "${event.title}". This is the actual reminder ping. Short and clear.`;
    case "reminder_status":
      return `User asks about their pending reminders. Active: ${event.items.map((i) => `"${i.title}" at ${i.when}`).join("; ")}. Tell them clearly and naturally.`;
    case "reminder_status_empty":
      return "User asks about reminders but they have none pending. Tell them naturally.";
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
) {
  const apiKey = process.env.OPENROUTER_API_KEY;

  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is missing in .env");
  }

  let systemContent = `${SYSTEM_PROMPT}${PLAIN_TEXT_SUFFIX}\n\nSituation — write a natural reply for this (word it fresh each time, stay in character):\n${describeEvent(event)}`;

  if (memories.length > 0) {
    const memoryList = memories.map((item) => `- ${item}`).join("\n");
    systemContent += `\n\nThings you remember about this user:\n${memoryList}`;
  }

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

  return llmReply(messages, 250);
}

export async function decideMessage(userMessage, history = [], memories = []) {
  const apiKey = process.env.OPENROUTER_API_KEY;

  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is missing in .env");
  }

  let systemContent = buildRoutingPrompt();

  if (memories.length > 0) {
    const memoryList = memories.map((item) => `- ${item}`).join("\n");
    systemContent += `\n\nThings you remember about this user:\n${memoryList}`;
  }

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
    { role: "user", content: userMessage },
  ];

  let raw = await callLlm(messages, 400, 0.3, TIMEOUT_MS, true, {
    model: ROUTING_MODEL,
    fallbacks: ROUTING_FALLBACKS,
  });
  let decision = normalizeDecision(raw);

  if (isSoftFallback(decision)) {
    raw = await callLlm(messages, 400, 0.2, TIMEOUT_MS, true, {
      model: ROUTING_MODEL,
      fallbacks: ROUTING_FALLBACKS,
    });
    decision = normalizeDecision(raw);
  }

  if (decision.type === "needs_compose") {
    return chatDecision(userMessage, history, memories);
  }

  if (
    decision.type === "reminder" &&
    (decision.invalid || !hasSpecificTimePhrase(decision.time_phrase))
  ) {
    return chatDecision(userMessage, history, memories);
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
  if (/\d{1,2}(:\d{2})?\s*(am|pm)\b/.test(p)) return true;
  if (/\d{1,2}(am|pm)\b/.test(p)) return true;

  // Bare clock times like "9:59" or "9" — backend handles am/pm ambiguity.
  if (/\b\d{1,2}(:\d{2})?\b/.test(p)) return true;

  return false;
}

async function chatDecision(userMessage, history, memories) {
  // Untimed "reminder" → chat. Uses full brain.md via getChatReply (same personality as routing).
  return {
    type: "chat",
    reply: await getChatReply(userMessage, history, memories),
  };
}

const ROUTING_RULES = `Routing task — output ONE JSON object only. No markdown or prose outside the JSON.

For chat and ask: write the "reply" field using the full personality defined below — voice, emotional core, memory usage, endings, boundaries, and all examples. Do not use a thinner or generic tone.

chat → {"type":"chat","reply":"..."}
ask → {"type":"ask","reply":"..."} (one question only, same full personality)
reminder → {"type":"reminder","title":"task only","time_phrase":"user's time words exactly"} — NO reply field. Backend saves the reminder and generates confirmation.
reminder_update → {"type":"reminder_update","title":"corrected task only","reply":"..."} — user is fixing a reminder they JUST set (e.g. mom→dad, whatsapp→instagram). Same scheduled time, no time_phrase. Include reply confirming the change.
search → {"type":"search","query":"..."} (live info only: weather, news, scores, prices)

Scheduled ping detection — use reminder type for ANY phrasing where the user wants a ping at a specific time. Examples (all → reminder, NOT chat):
- "remind me at 9:22 to call mom"
- "at 5pm call dad"
- "ping me in 20 min about the meeting"
- "don't let me forget to take meds at 8am"
- "9:22 call mom" / "tomorrow at 9 call john"

NOT a reminder (use chat): task with no time — "i need to finish my assignment", "don't forget about X" with no when.
NOT a reminder: "remind me to call mom" with no time — chat, maybe ask when.
reminder_update: user corrects a reminder from the last few messages — NOT a brand-new reminder.

CRITICAL — never fake a reminder in chat:
- If the user wants a ping at a specific time, you MUST output type "reminder". NEVER output type "chat" with "done, i'll ping you", "got it, i'll remind you", etc. — that does NOT save the reminder.
- The confirmation message is sent by the backend after save. Your job in routing is only to classify and extract title + time_phrase.

Priority: reminder_update > reminder > search > chat. Greetings = chat, not ask.

CRITICAL — routing format overrides the "reply with message text only" rule in personality:
- Your entire response must be ONE valid JSON object. No plain text outside JSON.
- Put elio's personality in the "reply" field for chat/ask/reminder_update only — never output {} or an empty object.
- Example chat: {"type":"chat","reply":"hey | what's up"}
- Example reminder: {"type":"reminder","title":"call mom","time_phrase":"9:22"}`;

function buildRoutingPrompt() {
  return `${ROUTING_RULES}\n\n---\n\nPersonality — use all of this for the "reply" field in chat/ask JSON:\n\n${SYSTEM_PROMPT}`;
}

function isSoftFallback(decision) {
  return decision.type === "needs_compose";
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
    return { type: "needs_compose", event: { type: "routing_unclear" } };
  }

  const parsed = parseJsonFromReply(raw);

  if (parsed && Object.keys(parsed).length === 0) {
    return { type: "needs_compose", event: { type: "routing_unclear" } };
  }

  if (parsed && !parsed.type) {
    const loose = chatReplyFromParsed(parsed);
    if (loose && !isBareJsonShell(loose)) {
      return { type: "chat", reply: loose };
    }
    return { type: "needs_compose", event: { type: "routing_unclear" } };
  }

  if (!parsed?.type) {
    const reply = cleanReply(raw);
    if (reply && !isBareJsonShell(reply)) {
      return { type: "chat", reply };
    }
    return { type: "needs_compose", event: { type: "routing_unclear" } };
  }

  if (parsed.type === "ask") {
    const reply = chatReplyFromParsed(parsed);
    if (!reply || isBareJsonShell(reply)) {
      return { type: "needs_compose", event: { type: "routing_unclear" } };
    }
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
    if (!reply || isBareJsonShell(reply)) {
      return { type: "needs_compose", event: { type: "routing_unclear" } };
    }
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

  if (parsed.type === "reminder_update") {
    const title = String(parsed.title || "").trim();
    if (!title) {
      return { type: "needs_compose", event: { type: "routing_unclear" } };
    }

    const reply = chatReplyFromParsed(parsed);
    return { type: "reminder_update", title, reply: reply || null };
  }

  if (parsed.type === "search" && parsed.query) {
    return { type: "search", query: String(parsed.query).trim() };
  }

  return { type: "needs_compose", event: { type: "routing_unclear" } };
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
  return !/^(null|\[null\]|undefined)$/i.test(t);
}

export async function getChatReplyWithSearch(
  userMessage,
  history = [],
  memories = [],
  searchResults,
) {
  const apiKey = process.env.OPENROUTER_API_KEY;

  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is missing in .env");
  }

  let systemContent = SYSTEM_PROMPT;

  if (memories.length > 0) {
    const memoryList = memories.map((item) => `- ${item}`).join("\n");
    systemContent += `\n\nThings you remember about this user:\n${memoryList}`;
  }

  systemContent += `\nSearch results:\n${searchResults}\nAnswer from these. Stay in Elio's style.`;

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
    { role: "user", content: userMessage },
  ];

  return llmReply(messages, 250);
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

async function callLlm(
  messages,
  maxTokens = 150,
  temperature = 0.7,
  timeoutMs = TIMEOUT_MS,
  jsonMode = false,
  { model = MODEL, fallbacks = FALLBACK_MODELS } = {},
) {
  const apiKey = process.env.OPENROUTER_API_KEY;

  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is missing in .env");
  }

  const modelChain = [model, ...fallbacks.filter((m) => m !== model)];

  const payload = {
    model,
    models: modelChain,
    messages,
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
      return message?.content || "";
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
