import dotenv from "dotenv";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { composio } from "./lib/composio.js";
import { hasActiveCalendarConnection } from "./lib/calendarConnect.js";
import { hasActiveDocsConnection } from "./lib/docsConnect.js";
import { hasActiveDriveConnection } from "./lib/driveConnect.js";
import { hasActiveGithubConnection } from "./lib/githubConnect.js";
import { hasActiveTasksConnection } from "./lib/tasksConnect.js";
import { track } from "./lib/posthog.js";
import {
  getCurrentCity,
  setPendingCalendarIntent,
  setPendingDocsIntent,
  setPendingDriveIntent,
  setPendingGithubIntent,
  setPendingTasksIntent,
} from "./lib/session.js";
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
const MODEL = (process.env.OPENROUTER_MODEL || "deepseek/deepseek-v4-pro").trim();
// DeepSeek Pro is slower than Flash — especially with tools / thinking.
const TIMEOUT_MS = Number(process.env.OPENROUTER_TIMEOUT_MS) || 45000;
const IS_DEEPSEEK = /deepseek/i.test(MODEL);

const PLAIN_TEXT_SUFFIX = `

CRITICAL OUTPUT FORMAT — HARD RULE:
Output ONLY the plain message text the user should read on Telegram. Never JSON. Never a code fence. Never keys like "type", "action", "reply". Never wrap in braces { }. If your first character would be "{", stop and start over with the actual message. Use "|" only to split bubbles when the parts say different things — never send two bubbles that repeat the same confirmation. Nothing else about the reply's structure — just the words.`;

const LAST_RESORT_REPLY = "hey — something glitched on my end. try again?";

async function llmReply(messages, maxTokens = 350, trackingId = null) {
  // One primary attempt — a second full LLM round-trip only on soft failure /
  // truncated scrap (e.g. "ro" from a cut-off JSON reply), not on every call.
  const first = await callLlm(
    messages,
    maxTokens,
    0.6,
    TIMEOUT_MS,
    false,
    trackingId,
  );
  const reply = cleanReply(first.content);
  if (
    isUsableReply(reply) &&
    !looksTruncatedOutput(reply, first.finishReason)
  ) {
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
  if (
    isUsableReply(retryReply) &&
    !looksTruncatedOutput(retryReply, retry.finishReason)
  ) {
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

  const replyFieldClosed =
    /"(?:reply|response|message|text)"\s*:\s*"(?:[^"\\]|\\.)*"/i.test(stripped);
  const jsonClosed =
    stripped.endsWith("}") &&
    (stripped.match(/\{/g) || []).length <=
      (stripped.match(/\}/g) || []).length;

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
  const text = obj.reply ?? obj.response ?? obj.message ?? obj.text ?? null;
  if (!text) return null;
  const trimmed = String(text).trim();
  return trimmed && !isBareJsonShell(trimmed) ? trimmed : null;
}

function normalizeBubbleSeparators(text) {
  return String(text || "")
    .trim()
    .replace(/\|{2,}/g, "|");
}

function normalizeForBubbleCompare(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/\bremind(?:ers?|ing|ed)?\b/g, "remind")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const BUBBLE_STOPWORDS = new Set([
  "and",
  "the",
  "for",
  "you",
  "your",
  "to",
  "a",
  "an",
  "set",
  "got",
  "it",
  "done",
  "added",
  "okay",
  "ok",
  "sure",
  "yep",
  "with",
  "that",
  "this",
]);

// Near-duplicate success lines ("added X" / "done — X") must not become two Telegram bubbles.
function bubblesNearDuplicate(a, b) {
  const na = normalizeForBubbleCompare(a);
  const nb = normalizeForBubbleCompare(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (
    na.length >= 12 &&
    nb.length >= 12 &&
    (na.includes(nb) || nb.includes(na))
  ) {
    return true;
  }
  const ta = [
    ...new Set(
      na
        .split(" ")
        .filter((w) => w.length > 2 && !BUBBLE_STOPWORDS.has(w)),
    ),
  ];
  const tb = new Set(
    nb.split(" ").filter((w) => w.length > 2 && !BUBBLE_STOPWORDS.has(w)),
  );
  if (ta.length === 0 || tb.size === 0) return false;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  return inter / Math.min(ta.length, tb.size) >= 0.55;
}

export function splitIntoBubbles(reply) {
  if (!isUsableReply(reply)) return [];

  const bubbles = normalizeBubbleSeparators(String(reply))
    .split("|")
    .map((b) => b.trim())
    .filter((b) => b && (b.length > 3 || isAllowedShortReply(b)));

  const unique = [];
  for (const bubble of bubbles) {
    if (unique.some((prev) => bubblesNearDuplicate(prev, bubble))) continue;
    unique.push(bubble);
  }
  return unique;
}

function joinUniqueToolReplies(parts) {
  const usable = (Array.isArray(parts) ? parts : []).filter(
    (p) => typeof p === "string" && isUsableReply(p),
  );
  const unique = [];
  for (const part of usable) {
    if (unique.some((prev) => bubblesNearDuplicate(prev, part))) continue;
    unique.push(part.trim());
  }
  if (unique.length === 0) return null;
  if (unique.length === 1) return unique[0];
  // One Telegram message — avoid "|" so we don't reintroduce double bubbles.
  return unique.join(". ");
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
  const systemContent = appendContextToSystem(
    SYSTEM_PROMPT + PLAIN_TEXT_SUFFIX,
    {
      memories,
      conversationSummary,
      userName,
      currentCity: getCurrentCity(trackingId),
      timezone,
    },
  );

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
    { role: "user", content: userMessage },
  ];

  return llmReply(messages, 350, trackingId);
}

const CALENDAR_TOOLKIT = "googlecalendar";

// A plain toolkit fetch returns the first 20 GOOGLECALENDAR tools alphabetically
// — all ACL and calendar-list admin plumbing, without CREATE_EVENT. These are the
// slugs a personal companion actually needs.
const CALENDAR_TOOL_SLUGS = [
  "GOOGLECALENDAR_CREATE_EVENT",
  "GOOGLECALENDAR_QUICK_ADD",
  "GOOGLECALENDAR_FIND_EVENT",
  "GOOGLECALENDAR_EVENTS_LIST",
  "GOOGLECALENDAR_UPDATE_EVENT",
  "GOOGLECALENDAR_DELETE_EVENT",
  "GOOGLECALENDAR_FIND_FREE_SLOTS",
];
const CALENDAR_TOOLS_TTL_MS = 30 * 60 * 1000;
// Need room for find-then-act (list → update/delete) before a final text round.
const CALENDAR_MAX_ROUNDS = 4;
const CALENDAR_TROUBLE_REPLY =
  "couldn't get to your calendar just now — try me again in a bit?";

// Tool schemas are the same for every user — cache once, not per Telegram id.
let calendarToolsCache = { fetchedAt: 0, tools: [] };
function looksLikeCalendarCapabilityRefusal(text) {
  const t = String(text || "").toLowerCase();
  if (!t.trim()) return false;
  return (
    /can'?t (actually )?(add|put|create|access|use|reach|touch|edit|manage|see|check|read|view|list|open).{0,40}calen/.test(
      t,
    ) ||
    /don'?t (actually )?have (access to )?(.{0,20})calen/.test(t) ||
    /no (way to|access to).{0,40}calen/.test(t) ||
    (/calen/.test(t) && /remind you/.test(t)) ||
    (/calen/.test(t) && /check .{0,20}(app|directly)/.test(t)) ||
    /connect (your )?google calendar first/.test(t) ||
    /do that from the menu/.test(t) ||
    /from the (bot )?menu/.test(t)
  );
}

// Model sometimes ignores tools and invents "i can't add to calendar / i can
// remind you" from older prompt habits. Those replies must never ship when
// calendar tools were actually available.

const CALENDAR_HINTS = [
  // calendar + common misspelling "calender" / plurals
  /\bcalend[ae]rs?\b/i,
  /\bg-?cal\b/i,
  /\bmeetings?\b/i,
  // appointment + typo "appoinment"
  /\bappoin\w*ments?\b/i,
  /\bagenda\b/i,
  /\bschedul(?:e|ed|es|ing)\b/i,
  /\breschedul/i,
  /\bmy events?\b/i,
  /\b(?:add|create|put|book|cancel|move|delete|remove)\b[^.!?]{0,40}\bevents?\b/i,
  /\b(?:add|put|book|create).{0,80}\bcalend/i,
  /\bfree\s+(?:slot|slots|time)\b/i,
  /\bam i (?:free|busy)\b/i,
  /\bbook\s+(?:a|an|me)\b/i,
  /\bwhat(?:'?s| is| are).{0,40}\b(?:on|in|for)\b.{0,20}\b(?:my\s+)?(?:calen|agenda|schedule)/i,
  /\b(?:show|list|check|see)\b.{0,30}\b(?:calen|agenda|schedule|events?)\b/i,
  // "dentist friday 5pm" / "lunch tomorrow at 1" — day + clock time.
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun|tomorrow|today|tonight)\b.{0,40}\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i,
  /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b.{0,40}\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun|tomorrow|today)\b/i,
];

function historyLooksLikeDomain(history, patterns) {
  const recent = (Array.isArray(history) ? history : []).slice(-8);
  for (const msg of recent) {
    const c = String(msg?.content || "");
    if (!c.trim()) continue;
    if (patterns.some((p) => p.test(c))) return true;
  }
  return false;
}

function looksCalendarFollowUp(text, history = []) {
  const t = String(text || "").trim();
  if (!t) return false;
  // "yes at 5am", "5.am at the factory", "move it to 5", bare time/location replies
  const followUpShape =
    /^(yes|yeah|yep|yup|ok|okay|sure)\b/i.test(t) ||
    /\b(?:move|change|update|reschedul|shift|delete|remove|cancel)\b/i.test(
      t,
    ) ||
    /\bat\s+\d{1,2}/i.test(t) ||
    /\b\d{1,2}\s*[.:]?\s*(am|pm)\b/i.test(t) ||
    /\blocation\b/i.test(t) ||
    /\b(?:make it|put it|set it)\b/i.test(t);
  if (!followUpShape) return false;
  return historyLooksLikeDomain(history, [
    /\bcalend[ae]r\b/i,
    /\balready on your calendar\b/i,
    /\b(?:added|moved|scheduled|booked)\b/i,
    /\b(?:event|meeting|appointment)\b/i,
    /\b(?:am|pm)\b/i,
    /\baug\b|\bjan\b|\bfeb\b|\bmar\b|\bapr\b|\bjun\b|\bjul\b|\bsep\b|\boct\b|\bnov\b|\bdec\b/i,
  ]);
}

function looksCalendarRelated(text, history = []) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;
  if (CALENDAR_HINTS.some((pattern) => pattern.test(trimmed))) return true;
  return looksCalendarFollowUp(trimmed, history);
}

export { looksCalendarRelated };

function wantsCalendarTool(text) {
  const t = String(text || "");
  return (
    /\b(add|create|put|book|cancel|move|delete|remove|reschedul|change|update|shift)\b/i.test(
      t,
    ) ||
    /\bwhat(?:'?s| is| are).{0,40}\b(?:on|in|for)\b.{0,20}\b(?:my\s+)?(?:calen|agenda|schedule)/i.test(
      t,
    ) ||
    /\b(?:show|list|check|see)\b.{0,30}\b(?:calen|agenda|schedule|events?)\b/i.test(
      t,
    ) ||
    /\b(?:what'?s on|whats on)\b/i.test(t) ||
    /\bfree\s+(?:slot|slots|time)\b/i.test(t) ||
    /\bam i (?:free|busy)\b/i.test(t) ||
    /^(yes|yeah|yep|yup|ok|okay|sure)\b/i.test(t) ||
    /\b\d{1,2}\s*[.:]?\s*(am|pm)\b/i.test(t) ||
    /\bat\s+\d{1,2}/i.test(t) ||
    /\blocation\b/i.test(t)
  );
}

function wantsCalendarMutation(text) {
  const t = String(text || "");
  return (
    /\b(add|create|put|book|cancel|move|delete|remove|reschedul|change|update|shift)\b/i.test(
      t,
    ) ||
    /^(yes|yeah|yep|yup|ok|okay|sure)\b/i.test(t) ||
    /\b\d{1,2}\s*[.:]?\s*(am|pm)\b/i.test(t) ||
    /\bat\s+\d{1,2}/i.test(t) ||
    /\blocation\b/i.test(t)
  );
}

function looksLikeCalendarMutationClaim(text) {
  return /\b(moved|updated|deleted|removed|cancelled|canceled|rescheduled|changed|added|scheduled|booked)\b/i.test(
    String(text || ""),
  );
}

async function fetchCalendarTools(userId) {
  if (!composio || !userId) return [];

  if (
    calendarToolsCache.tools.length > 0 &&
    Date.now() - calendarToolsCache.fetchedAt < CALENDAR_TOOLS_TTL_MS
  ) {
    return calendarToolsCache.tools;
  }

  const fetched = await composio.tools.get(String(userId), {
    tools: CALENDAR_TOOL_SLUGS,
  });
  const tools = Array.isArray(fetched) ? fetched : [];
  calendarToolsCache = { fetchedAt: Date.now(), tools };
  return tools;
}

// Composio reports an unlinked calendar as the same opaque "error executing the
// tool" as any other failure, so asking about the connection is the only reliable
// way to tell "run /connect_calendar" apart from "google hiccuped". Only checked
// after a tool actually fails, to keep the working path at one round-trip.
async function hasCalendarConnection(userId) {
  return hasActiveCalendarConnection(userId);
}

function parseToolArguments(toolCall) {
  const raw = toolCall?.function?.arguments;
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

// Composio strips timezone offsets from datetimes and falls back to UTC when
// timezone is omitted — so "5pm" without Asia/Kolkata lands 5.5h off and looks
// "missing" when the user checks their local calendar.
function normalizeCalendarToolArguments(slug, args, timezone) {
  const out = { ...(args && typeof args === "object" ? args : {}) };
  const tz = isValidIanaTimezone(timezone) ? timezone : "Asia/Kolkata";
  const mutating =
    /CREATE_EVENT|QUICK_ADD|UPDATE_EVENT|PATCH_EVENT|DELETE_EVENT|FIND_EVENT|EVENTS_LIST|FIND_FREE_SLOTS/i.test(
      String(slug || ""),
    );

  if (mutating && !out.calendar_id && !out.calendarId) {
    out.calendar_id = "primary";
  }

  // UPDATE/DELETE need event_id — accept common aliases from the model.
  if (/UPDATE_EVENT|DELETE_EVENT|PATCH_EVENT/i.test(String(slug || ""))) {
    if (!out.event_id) {
      out.event_id =
        out.eventId ||
        out.id ||
        out.event_Id ||
        out.event?.id ||
        null;
    }
    delete out.eventId;
  }

  if (
    /CREATE_EVENT|UPDATE_EVENT|PATCH_EVENT|QUICK_ADD/i.test(String(slug || ""))
  ) {
    if (!out.timezone) out.timezone = tz;
    // Meet links often fail on personal Gmail and can abort the whole create.
    if (out.create_meeting_room === undefined) out.create_meeting_room = false;

    if (
      /CREATE_EVENT|UPDATE_EVENT/i.test(String(slug || "")) &&
      out.start_datetime &&
      !out.end_datetime &&
      out.event_duration_hour == null &&
      out.event_duration_minutes == null
    ) {
      out.event_duration_hour = 1;
      out.event_duration_minutes = 0;
    }

    // Strip Z / offsets — Composio wants naive local time + separate timezone.
    for (const key of ["start_datetime", "end_datetime"]) {
      if (typeof out[key] === "string") {
        out[key] = out[key]
          .replace(/\.\d{1,3}/, "")
          .replace(/(Z|[+-]\d{2}:?\d{2})$/i, "");
      }
    }
  }

  return out;
}

async function resolveCalendarConnectedAccountId(userId) {
  const accounts = await composio.connectedAccounts.list({
    userIds: [String(userId)],
    toolkitSlugs: [CALENDAR_TOOLKIT],
    statuses: ["ACTIVE"],
  });
  return accounts?.items?.[0]?.id || null;
}

async function runCalendarTool(userId, toolCall, timezone = null) {
  const slug = toolCall?.function?.name;
  if (!slug) throw new Error("calendar tool call arrived with no name");

  const args = normalizeCalendarToolArguments(
    slug,
    parseToolArguments(toolCall),
    timezone,
  );

  const executeBody = {
    userId: String(userId),
    arguments: args,
    // No toolkit versions are pinned for this project, so "latest" is expected.
    dangerouslySkipVersionCheck: true,
  };

  // Pin the exact OAuth connection for this Telegram user when we can resolve
  // it — avoids silent "no account / wrong account" executes.
  try {
    const connectedAccountId = await resolveCalendarConnectedAccountId(userId);
    if (connectedAccountId) {
      executeBody.connectedAccountId = connectedAccountId;
    }
  } catch (err) {
    console.error("Calendar connected-account resolve failed:", err.message);
  }

  console.log(
    "Calendar execute:",
    slug,
    "userId=",
    userId,
    "args=",
    JSON.stringify({
      summary: args.summary,
      event_id: args.event_id,
      location: args.location,
      start_datetime: args.start_datetime,
      end_datetime: args.end_datetime,
      timezone: args.timezone,
      calendar_id: args.calendar_id,
      event_duration_hour: args.event_duration_hour,
      event_duration_minutes: args.event_duration_minutes,
    }),
  );

  if (/UPDATE_EVENT|DELETE_EVENT/i.test(slug) && !args.event_id) {
    throw new Error("calendar update/delete requires event_id — find the event first");
  }

  if (/UPDATE_EVENT/i.test(slug) && !args.start_datetime) {
    throw new Error(
      "calendar update requires start_datetime — pass the new or existing start time",
    );
  }

  const result = await composio.tools.execute(slug, executeBody);

  if (result?.successful === false) {
    throw new Error(String(result?.error || "calendar tool failed"));
  }

  const data = result?.data ?? {};

  // CREATE/UPDATE should return an event id or link — otherwise don't let the
  // model claim it landed on the calendar.
  if (/CREATE_EVENT|UPDATE_EVENT|QUICK_ADD/i.test(slug)) {
    const eventId =
      data.id ||
      data.event_id ||
      data.eventId ||
      data.response_data?.id ||
      data.response?.id ||
      args.event_id ||
      null;
    const htmlLink =
      data.htmlLink ||
      data.html_link ||
      data.response_data?.htmlLink ||
      data.response?.htmlLink;
    if (!eventId && !htmlLink) {
      console.error(
        "Calendar mutate returned no event id/link:",
        JSON.stringify(data).slice(0, 500),
      );
      throw new Error("calendar tool returned no event confirmation");
    }
  }

  // DELETE often returns empty body — treat execute success as ok.
  if (/DELETE_EVENT/i.test(slug)) {
    return { ...(data && typeof data === "object" ? data : {}), deleted: true };
  }

  return data;
}

// Same chat reply as always, except the model can reach the user's real google
// calendar through Composio first. Tool output never reaches the user directly —
// it goes back to the model, which phrases the confirmation itself.
export async function getChatReplyWithCalendar(
  userMessage,
  history = [],
  memories = [],
  conversationSummary = null,
  userName = null,
  trackingId = null,
  // Must be Telegram ctx.from.id — same identity commands.js uses for Composio.
  // Never pass chat.id here; in groups those diverge and calendar would bind wrong.
  composioUserId = null,
) {
  let tools = [];
  try {
    tools = await fetchCalendarTools(composioUserId);
  } catch (err) {
    console.error("Composio calendar tools unavailable:", err.message);
    return CALENDAR_TROUBLE_REPLY;
  }

  if (tools.length === 0) {
    console.error("Composio returned no Google Calendar tools");
    return CALENDAR_TROUBLE_REPLY;
  }

  const timezone = await resolveReplyTimezone(trackingId);
  let systemContent = appendContextToSystem(SYSTEM_PROMPT + PLAIN_TEXT_SUFFIX, {
    memories,
    conversationSummary,
    userName,
    currentCity: getCurrentCity(trackingId),
    timezone,
  });

  systemContent += `\n\nGoogle Calendar — HARD OVERRIDE (beats any earlier "tools / nothing else" line):
- You CAN reach this user's real Google Calendar through the tools in this request. Use them for add / move / cancel / check.
- Do NOT say you can't add to their calendar. Do NOT say you can't see their events. Do NOT tell them to open the calendar app instead. Do NOT offer reminders as a substitute — reminders do not exist.
- If the user also asks to be reminded / set a task, ONLY handle the calendar event here. Confirm the event only — do not invent a reminder confirmation.
- To answer "what's on my calendar" / "what are in my calendar", call GOOGLECALENDAR_EVENTS_LIST or GOOGLECALENDAR_FIND_EVENT and summarize the real results.
- To move/change/update/delete an existing event: FIND_EVENT (or EVENTS_LIST) first to get the real event_id, then UPDATE_EVENT or DELETE_EVENT with that event_id. Never invent an event_id. UPDATE_EVENT requires event_id + start_datetime (use the new time, or the existing start if only location/title changes).
- Work out "tomorrow", "next friday", "8pm", "5.am" from the current date and time above.
- For CREATE/UPDATE always send: timezone="${timezone}", calendar_id="primary", create_meeting_room=false, and start_datetime as naive local ISO like 2026-07-27T17:00:00 (no Z, no offset). If duration is missing, use event_duration_hour=1.
- If a detail you truly need is missing, ask for it in one short line instead of guessing.
- Never mention tools, functions, APIs, or JSON. Talk about the calendar the way a friend would.
- Only confirm after a tool result shows a real event id/link (or clear delete success). Never claim it worked if the tool failed. One short confirmation — do not repeat it in a second bubble.`;

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
    { role: "user", content: userMessage },
  ];

  let sawToolCall = false;
  const needsMutation = wantsCalendarMutation(userMessage);

  for (let round = 0; round < CALENDAR_MAX_ROUNDS; round++) {
    // The last round is text-only so the model always gets a chance to phrase a
    // reply instead of looping on tool calls forever.
    const lastRound = round === CALENDAR_MAX_ROUNDS - 1;
    // First pass: require a tool when the ask is clearly a calendar action, so
    // the model can't dodge into "i can't add that" without trying.
    const forceTool =
      !sawToolCall && !lastRound && wantsCalendarTool(userMessage);
    const response = await callLlm(
      messages,
      lastRound ? 220 : 500,
      0.4,
      TIMEOUT_MS,
      false,
      trackingId,
      tools,
      lastRound ? "none" : forceTool ? "required" : "auto",
    );
    const toolCalls = response.toolCalls || [];

    if (toolCalls.length === 0) {
      const reply = cleanReply(response.content);
      if (
        isUsableReply(reply) &&
        !looksTruncatedOutput(reply, response.finishReason)
      ) {
        if (!sawToolCall && looksLikeCalendarCapabilityRefusal(reply)) {
          return CALENDAR_TROUBLE_REPLY;
        }
        // Block hallucinated "moved/updated/deleted" when no tool ran.
        if (
          !sawToolCall &&
          needsMutation &&
          looksLikeCalendarMutationClaim(reply)
        ) {
          if (!lastRound) continue;
          return CALENDAR_TROUBLE_REPLY;
        }
        return reply;
      }
      break;
    }

    sawToolCall = true;

    messages.push(assistantToolTurnMessage(response, toolCalls));

    for (const toolCall of toolCalls) {
      try {
        const data = await runCalendarTool(composioUserId, toolCall, timezone);
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify(data).slice(0, 4000),
        });
      } catch (err) {
        console.error(
          `Calendar tool ${toolCall?.function?.name} failed:`,
          err.message,
        );

        try {
          if (!(await hasCalendarConnection(composioUserId))) {
            setPendingCalendarIntent(composioUserId, userMessage);
            return {
              type: "calendar_needs_connect",
              pendingMessage: userMessage,
            };
          }
        } catch (checkErr) {
          console.error("Calendar connection check failed:", checkErr.message);
        }

        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify({
            failed: true,
            note: "This calendar action did not go through. Tell the user it didn't work and they can try again shortly. Do not say it succeeded.",
          }),
        });
      }
    }
  }

  return CALENDAR_TROUBLE_REPLY;
}

const TASKS_TOOLKIT = "googletasks";

const TASK_TOOL_SLUGS = [
  "GOOGLETASKS_INSERT_TASK",
  "GOOGLETASKS_LIST_TASKS",
  "GOOGLETASKS_LIST_ALL_TASKS",
  "GOOGLETASKS_LIST_TASK_LISTS",
  "GOOGLETASKS_GET_TASK",
  "GOOGLETASKS_PATCH_TASK",
  "GOOGLETASKS_DELETE_TASK",
];
const TASKS_TOOLS_TTL_MS = 30 * 60 * 1000;
// Remove/complete needs list (find id) then mutate — 2 rounds was too few
// because the last round is text-only (tool_choice none).
const TASKS_MAX_ROUNDS = 4;
const TASKS_TROUBLE_REPLY =
  "couldn't get to your tasks just now — try me again in a bit?";

let tasksToolsCache = { fetchedAt: 0, tools: [] };

function looksLikeTasksCapabilityRefusal(text) {
  const t = String(text || "").toLowerCase();
  if (!t.trim()) return false;
  return (
    /can'?t (actually )?(add|put|create|access|use|reach|touch|edit|manage|see|check|read|view|list|open).{0,40}(task|todo|to-?do)/.test(
      t,
    ) ||
    /don'?t (actually )?have (access to )?(.{0,20})(task|todo)/.test(t) ||
    /no (way to|access to).{0,40}(task|todo)/.test(t) ||
    /connect (your )?google tasks? first/.test(t) ||
    (/(task|todo)/.test(t) && /from the (bot )?menu/.test(t)) ||
    (/(task|todo)/.test(t) && /remind you/.test(t))
  );
}

const TASK_HINTS = [
  /\btasks?\b/i,
  /\btodos?\b/i,
  /\bto-?dos?\b/i,
  /\bto do\b/i,
  /\bchecklist\b/i,
  /\bgoogle tasks?\b/i,
  // "remind me the day before" → Google Tasks (no separate reminder system).
  /\bremind(?:ers?|ing|ed)?\b/i,
  /\bremind me\b/i,
  // Flexible: "add milk to my todo/task/list/stuff" — any "add X to/on my Y"
  /\b(?:add|put|create)\s+.+\s+(?:to|on)\s+my\s+\w+/i,
  /\b(?:mark|complete|finish|check off).{0,40}\b(?:as\s+)?(?:done|complete|completed)\b/i,
  /\b(?:delete|remove|clear).{0,40}\b(?:tasks?|todos?|to-?dos?|items?)\b/i,
  /\bwhat(?:'?s| is| are).{0,40}\b(?:on|in|for)\b.{0,20}\b(?:my\s+)?(?:tasks?|todos?|to-?dos?|list|checklist)\b/i,
  /\b(?:show|list|check|see)\b.{0,30}\b(?:my\s+)?(?:tasks?|todos?|to-?dos?|list|checklist)\b/i,
];

function looksTasksRelated(text, history = []) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;
  // Pure calendar phrases stay on the calendar path — unless they also ask
  // to be reminded / have a task side.
  if (
    /\b(calend[ae]r|appoin\w*ment|meeting|g-?cal)\b/i.test(trimmed) &&
    !/\b(task|todo|to-?do|to do|list|checklist|remind)\b/i.test(trimmed)
  ) {
    return false;
  }
  // Don't treat "add X to my contacts" as a tasks ask.
  if (
    /\b(contacts?|phone\s*book|address\s*book)\b/i.test(trimmed) &&
    !/\b(task|todo|to-?do|to do|checklist)\b/i.test(trimmed)
  ) {
    return false;
  }
  // Docs create/edit with "tasks" only as the topic ("create a doc about my tasks")
  // must stay on Docs — unless they also clearly ask to add/manage a task.
  const looksLikeDocsAction =
    /\b(google\s*docs?|documents?)\b/i.test(trimmed) ||
    /\b(?:create|make|write|start|update|edit|delete|remove|trash|find|search|open|read)\b.{0,40}\bdocs?\b/i.test(
      trimmed,
    );
  const looksLikeTasksAction =
    // Require task/todo as the direct object: "add a task", "create todo"
    // — not "create a doc about my tasks".
    /\b(?:add|create|make|new)\s+(?:a\s+|an\s+|new\s+|google\s+)*(?:tasks?|todos?|to-?dos?)\b/i.test(
      trimmed,
    ) ||
    /\b(?:add|put|create)\b.+\b(?:to|on)\s+(?:my\s+)?(?:tasks?|todos?|to-?dos?|checklist)\b/i.test(
      trimmed,
    ) ||
    /\b(?:mark|complete|finish|delete|remove|list|show|check|see)\b.{0,40}\b(?:tasks?|todos?|to-?dos?|checklist)\b/i.test(
      trimmed,
    ) ||
    /\bwhat(?:'?s| is| are).{0,40}\b(?:on|in|for)\b.{0,20}\b(?:my\s+)?(?:tasks?|todos?|to-?dos?|list|checklist)\b/i.test(
      trimmed,
    );
  if (looksLikeDocsAction && !looksLikeTasksAction) {
    return false;
  }
  // "add this to my doc" should not hit the flexible tasks pattern.
  if (
    /\b(?:add|put|write|append)\b.+\b(?:to|on|in)\s+(?:my\s+)?docs?\b/i.test(
      trimmed,
    ) &&
    !/\b(task|todo|to-?do|checklist|remind)\b/i.test(trimmed)
  ) {
    return false;
  }
  if (TASK_HINTS.some((pattern) => pattern.test(trimmed))) return true;
  return looksTasksFollowUp(trimmed, history);
}

function looksTasksFollowUp(text, history = []) {
  const t = String(text || "").trim();
  if (!t) return false;
  const followUpShape =
    /^(yes|yeah|yep|yup|ok|okay|sure)\b/i.test(t) ||
    /\b(?:mark|complete|finish|delete|remove|update|change)\b/i.test(t) ||
    /\b(?:done|finished)\b/i.test(t);
  if (!followUpShape) return false;
  return historyLooksLikeDomain(history, [
    /\btasks?\b/i,
    /\btodos?\b/i,
    /\bto-?dos?\b/i,
    /\bremind\b/i,
    /\badded .+ to your tasks\b/i,
  ]);
}

export { looksTasksRelated };

function wantsTasksTool(text) {
  const t = String(text || "");
  return (
    /\b(add|create|put|delete|remove|mark|complete|finish|list|show|check|see|remind)\b/i.test(
      t,
    ) ||
    /\bwhat(?:'?s| is| are).{0,40}\b(?:tasks?|todos?|to-?dos?|list)\b/i.test(
      t,
    ) ||
    /\b(?:tasks?|todos?|to-?dos?)\b/i.test(t) ||
    /\b(?:add|put|create)\s+.+\s+(?:to|on)\s+my\s+\w+/i.test(t)
  );
}

async function fetchTasksTools(userId) {
  if (!composio || !userId) return [];

  if (
    tasksToolsCache.tools.length > 0 &&
    Date.now() - tasksToolsCache.fetchedAt < TASKS_TOOLS_TTL_MS
  ) {
    return tasksToolsCache.tools;
  }

  const fetched = await composio.tools.get(String(userId), {
    tools: TASK_TOOL_SLUGS,
  });
  const tools = Array.isArray(fetched) ? fetched : [];
  tasksToolsCache = { fetchedAt: Date.now(), tools };
  return tools;
}

async function hasTasksConnection(userId) {
  return hasActiveTasksConnection(userId);
}

async function resolveTasksConnectedAccountId(userId) {
  const accounts = await composio.connectedAccounts.list({
    userIds: [String(userId)],
    toolkitSlugs: [TASKS_TOOLKIT],
    statuses: ["ACTIVE"],
  });
  return accounts?.items?.[0]?.id || null;
}

function normalizeTasksToolArguments(slug, args) {
  const out = { ...(args && typeof args === "object" ? args : {}) };

  // Composio schemas mix snake_case and camelCase across tools.
  const listId =
    out.tasklist_id || out.tasklistId || out.taskListId || out.task_list_id;
  if (listId) {
    out.tasklist_id = listId;
    out.tasklistId = listId;
    out.taskListId = listId;
  }

  const taskId = out.task_id || out.taskId || out.id;
  if (taskId && /DELETE_TASK|PATCH_TASK|GET_TASK/i.test(String(slug || ""))) {
    out.task_id = taskId;
    out.taskId = taskId;
  }

  if (/INSERT_TASK|PATCH_TASK|DELETE_TASK|LIST_TASKS|GET_TASK/i.test(String(slug || ""))) {
    if (!out.tasklist_id && !out.tasklistId && !out.taskListId) {
      out.tasklist_id = "@default";
      out.tasklistId = "@default";
      out.taskListId = "@default";
    }
  }

  return out;
}

function compactTasksToolData(slug, data) {
  if (!/LIST_TASK|LIST_ALL_TASKS/i.test(String(slug || ""))) return data;

  const items =
    (Array.isArray(data) && data) ||
    data?.items ||
    data?.tasks ||
    data?.data?.items ||
    data?.response_data?.items ||
    data?.details ||
    [];

  if (!Array.isArray(items) || items.length === 0) {
    return { count: 0, tasks: [], note: "No tasks found." };
  }

  const tasks = items
    .filter((t) => t && typeof t === "object")
    .map((t) => ({
      id: t.id || t.task_id || t.taskId || null,
      title: t.title || null,
      status: t.status || null,
      due: t.due || null,
      tasklist_id:
        t.tasklist_id || t.tasklistId || t.taskListId || "@default",
    }))
    .filter((t) => t.id || t.title);

  return {
    count: tasks.length,
    tasks,
    note: "Use task id + tasklist_id for PATCH/DELETE. Do not invent ids.",
  };
}

async function runTasksTool(userId, toolCall) {
  const slug = toolCall?.function?.name;
  if (!slug) throw new Error("tasks tool call arrived with no name");

  const args = normalizeTasksToolArguments(slug, parseToolArguments(toolCall));

  if (/DELETE_TASK|PATCH_TASK/i.test(slug) && !args.task_id && !args.taskId) {
    throw new Error("tasks mutate missing task_id — list tasks first");
  }

  const executeBody = {
    userId: String(userId),
    arguments: args,
    dangerouslySkipVersionCheck: true,
  };

  try {
    const connectedAccountId = await resolveTasksConnectedAccountId(userId);
    if (connectedAccountId) {
      executeBody.connectedAccountId = connectedAccountId;
    }
  } catch (err) {
    console.error("Tasks connected-account resolve failed:", err.message);
  }

  console.log(
    "Tasks execute:",
    slug,
    "userId=",
    userId,
    "args=",
    JSON.stringify({
      title: args.title,
      notes: args.notes,
      status: args.status,
      task_id: args.task_id || args.taskId,
      tasklist_id: args.tasklist_id || args.tasklistId || args.taskListId,
      due: args.due,
    }),
  );

  const result = await composio.tools.execute(slug, executeBody);

  if (result?.successful === false) {
    throw new Error(String(result?.error || "tasks tool failed"));
  }

  const data = result?.data ?? {};

  if (/INSERT_TASK|PATCH_TASK/i.test(slug)) {
    const taskId =
      data.id ||
      data.task?.id ||
      data.task_id ||
      data.taskId ||
      data.response_data?.id ||
      data.response_data?.task?.id ||
      data.response?.id ||
      data.response?.task?.id;
    if (!taskId) {
      console.error(
        "Tasks mutate returned no task id:",
        JSON.stringify(data).slice(0, 500),
      );
      throw new Error("tasks tool returned no task confirmation");
    }
  }

  // Google Tasks DELETE often returns an empty body — treat API success as enough.
  if (/DELETE_TASK/i.test(slug)) {
    return {
      deleted: true,
      task_id: args.task_id || args.taskId,
      tasklist_id: args.tasklist_id || args.tasklistId || "@default",
    };
  }

  return compactTasksToolData(slug, data);
}

function fastTasksConfirm(toolCall, data) {
  const slug = toolCall?.function?.name || "";
  const args = parseToolArguments(toolCall);
  const title = data?.task?.title || args.title || data?.title || "that";
  if (/INSERT_TASK/i.test(slug)) {
    return `got it — added ${title} to your tasks`;
  }
  if (/PATCH_TASK/i.test(slug)) {
    const status = data?.task?.status || args.status;
    if (status === "completed") {
      return `done — marked ${title} complete`;
    }
    return `updated ${title}`;
  }
  if (/DELETE_TASK/i.test(slug)) {
    return data?.deleted
      ? `removed that from your tasks`
      : null;
  }
  return null;
}

export async function getChatReplyWithTasks(
  userMessage,
  history = [],
  memories = [],
  conversationSummary = null,
  userName = null,
  trackingId = null,
  composioUserId = null,
) {
  let tools = [];
  try {
    tools = await fetchTasksTools(composioUserId);
  } catch (err) {
    console.error("Composio tasks tools unavailable:", err.message);
    return TASKS_TROUBLE_REPLY;
  }

  if (tools.length === 0) {
    console.error("Composio returned no Google Tasks tools");
    return TASKS_TROUBLE_REPLY;
  }

  const timezone = await resolveReplyTimezone(trackingId);
  let systemContent = appendContextToSystem(SYSTEM_PROMPT + PLAIN_TEXT_SUFFIX, {
    memories,
    conversationSummary,
    userName,
    currentCity: getCurrentCity(trackingId),
    timezone,
  });

  systemContent += `\n\nGoogle Tasks — HARD OVERRIDE (beats any earlier "tools / nothing else" line):
- You CAN reach this user's real Google Tasks through the tools in this request. Use them for add / list / complete / update / delete.
- Do NOT say you can't manage their tasks. Do NOT invent a local reminder feature — reminders do not exist. Google Tasks only. "Remind me …" means create a Google Task with a due date.
- If the user also asked to put something on the calendar, ONLY handle the reminder/task here (e.g. due the day before). Do not claim you created a calendar event.
- For INSERT/PATCH/DELETE/LIST_TASKS use tasklist_id="@default" (also send tasklistId="@default" if the schema wants camelCase) unless you already know another list id. Prefer GOOGLETASKS_LIST_ALL_TASKS when finding a task by title or listing without a list name.
- To remove/delete a task: LIST_ALL_TASKS (or LIST_TASKS) first, match the title, then DELETE_TASK with that task's real id + tasklist_id. Never claim it was removed unless DELETE_TASK succeeded. Never invent a task id.
- "done / finished / complete X" → PATCH_TASK status=completed. "remove / delete X" → DELETE_TASK after listing.
- Only fulfill the latest user ask in this turn — don't invent extra tasks from older chat.
- For due dates, work from the current date/time above (timezone ${timezone}).
- If a detail you truly need is missing, ask in one short line instead of guessing.
- Never mention tools, functions, APIs, or JSON. Talk about tasks the way a friend would.
- Only confirm after a tool result shows a real task id (or clear delete success). Never claim it worked if the tool failed. One short confirmation — do not repeat it in a second bubble.`;

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
    { role: "user", content: userMessage },
  ];

  let sawToolCall = false;
  let sawSuccessfulDelete = false;
  const userAskedRemove =
    /\b(remove|delete|clear|trash)\b/i.test(userMessage) &&
    /\b(task|todo|to-?do|list)\b/i.test(userMessage);

  for (let round = 0; round < TASKS_MAX_ROUNDS; round++) {
    const lastRound = round === TASKS_MAX_ROUNDS - 1;
    const forceTool = !sawToolCall && !lastRound && wantsTasksTool(userMessage);
    const response = await callLlm(
      messages,
      lastRound ? 220 : 500,
      0.4,
      TIMEOUT_MS,
      false,
      trackingId,
      tools,
      lastRound ? "none" : forceTool ? "required" : "auto",
    );
    const toolCalls = response.toolCalls || [];

    if (toolCalls.length === 0) {
      const reply = cleanReply(response.content);
      if (
        isUsableReply(reply) &&
        !looksTruncatedOutput(reply, response.finishReason)
      ) {
        if (!sawToolCall && looksLikeTasksCapabilityRefusal(reply)) {
          return TASKS_TROUBLE_REPLY;
        }
        // Block fake "removed" replies when DELETE never succeeded.
        if (
          userAskedRemove &&
          !sawSuccessfulDelete &&
          /\b(removed|deleted|cleared)\b/i.test(reply)
        ) {
          return "couldn't remove that just now — try again?";
        }
        return reply;
      }
      break;
    }

    sawToolCall = true;

    messages.push(assistantToolTurnMessage(response, toolCalls));

    const fastBits = [];
    let allMutatesOk = true;

    for (const toolCall of toolCalls) {
      try {
        const data = await runTasksTool(composioUserId, toolCall);
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify(data).slice(0, 8000),
        });
        if (/DELETE_TASK/i.test(toolCall?.function?.name || "") && data?.deleted) {
          sawSuccessfulDelete = true;
        }
        const fast = fastTasksConfirm(toolCall, data);
        if (fast) fastBits.push(fast);
        else allMutatesOk = false;
      } catch (err) {
        allMutatesOk = false;
        console.error(
          `Tasks tool ${toolCall?.function?.name} failed:`,
          err.message,
        );

        try {
          if (!(await hasTasksConnection(composioUserId))) {
            setPendingTasksIntent(composioUserId, userMessage);
            return {
              type: "tasks_needs_connect",
              pendingMessage: userMessage,
            };
          }
        } catch (checkErr) {
          console.error("Tasks connection check failed:", checkErr.message);
        }

        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify({
            failed: true,
            note: "This tasks action did not go through. Tell the user it didn't work and they can try again shortly. Do not say it succeeded.",
          }),
        });
      }
    }

    // Skip a second LLM round for simple successful add/complete/delete.
    if (allMutatesOk && fastBits.length === toolCalls.length) {
      return fastBits.join(" | ");
    }
  }

  return TASKS_TROUBLE_REPLY;
}

const DOCS_TOOLKIT = "googledocs";

const DOCS_TOOL_SLUGS = [
  "GOOGLEDOCS_CREATE_DOCUMENT",
  "GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN",
  "GOOGLEDOCS_SEARCH_DOCUMENTS",
  "GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT",
  "GOOGLEDOCS_GET_DOCUMENT_BY_ID",
  "GOOGLEDOCS_INSERT_TEXT_ACTION",
  "GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN",
  // Whole-doc delete is a Drive action (Docs API has no delete-document tool).
  "GOOGLEDRIVE_TRASH_FILE",
];
const DOCS_TOOLS_TTL_MS = 30 * 60 * 1000;
const DOCS_MAX_ROUNDS = 4;
const DOCS_TROUBLE_REPLY =
  "couldn't get to your google docs just now — try me again in a bit?";

let docsToolsCache = { fetchedAt: 0, tools: [] };

function looksLikeDocsCapabilityRefusal(text) {
  const t = String(text || "").toLowerCase();
  if (!t.trim()) return false;
  return (
    /can'?t (actually )?(add|create|write|access|use|reach|touch|edit|manage|see|check|read|view|list|open|delete|remove|trash).{0,40}(doc|document|google docs)/.test(
      t,
    ) ||
    /don'?t (actually )?have (access to )?(.{0,20})(google docs|document)/.test(
      t,
    ) ||
    /no (way to|access to).{0,40}(google docs|document)/.test(t) ||
    /connect (your )?google docs? first/.test(t) ||
    (/\b(docs?|documents?)\b/.test(t) && /from the (bot )?menu/.test(t))
  );
}

const DOCS_HINTS = [
  /\bgoogle\s*docs?\b/i,
  /\bdocuments?\b/i,
  /\b(?:create|make|write|start)\b.{0,30}\b(?:a\s+)?(?:new\s+)?(?:google\s*)?docs?\b/i,
  /\b(?:create|make|write|start)\b.{0,30}\b(?:a\s+)?(?:new\s+)?documents?\b/i,
  /\b(?:add|put|write|append)\b.+\b(?:to|on|in)\s+(?:my\s+)?(?:google\s*)?docs?\b/i,
  /\b(?:find|search|open|read|show|get)\b.{0,40}\b(?:google\s*)?docs?\b/i,
  /\b(?:find|search|open|read|show|get)\b.{0,40}\bdocuments?\b/i,
  /\bwhat(?:'?s| is)\b.{0,30}\b(?:in|on)\b.{0,20}\b(?:my\s+)?(?:google\s*)?docs?\b/i,
  /\b(?:delete|remove|trash)\b.{0,40}\b(?:google\s*)?docs?\b/i,
  /\b(?:delete|remove|trash)\b.{0,40}\bdocuments?\b/i,
];

function looksDocsDeleteRelated(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;
  return (
    /\b(?:delete|remove|trash)\b.{0,50}\b(?:google\s*)?docs?\b/i.test(
      trimmed,
    ) ||
    /\b(?:delete|remove|trash)\b.{0,50}\bdocuments?\b/i.test(trimmed) ||
    /\b(?:delete|remove|trash)\b.{0,40}\b(?:that|the|my)\b.{0,20}\bdocs?\b/i.test(
      trimmed,
    )
  );
}

function looksDocsRelated(text, history = []) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;

  // Bare "docs" slang without create/write/google/document intent — skip.
  if (
    /\bdocs?\b/i.test(trimmed) &&
    !/\b(google\s*docs?|documents?|create|make|write|start|add|put|append|find|search|open|read|show|get|delete|remove|trash)\b/i.test(
      trimmed,
    )
  ) {
    return false;
  }

  if (
    /\b(calend[ae]r|appoin\w*ment|meeting|g-?cal)\b/i.test(trimmed) &&
    !/\b(google\s*docs?|documents?)\b/i.test(trimmed)
  ) {
    return false;
  }
  if (
    /\b(task|todo|to-?do|checklist)\b/i.test(trimmed) &&
    !/\b(google\s*docs?|documents?)\b/i.test(trimmed) &&
    // "create a doc … and add a task" is still docs-related (task word alone
    // must not wipe the docs intent).
    !/\b(?:create|make|write|start|update|edit|delete|remove|trash|find|search|open|read)\b.{0,40}\bdocs?\b/i.test(
      trimmed,
    )
  ) {
    return false;
  }

  if (DOCS_HINTS.some((pattern) => pattern.test(trimmed))) return true;
  return looksDocsFollowUp(trimmed, history);
}

function looksDocsFollowUp(text, history = []) {
  const t = String(text || "").trim();
  if (!t) return false;
  const followUpShape =
    /^(yes|yeah|yep|yup|ok|okay|sure)\b/i.test(t) ||
    /\b(?:delete|remove|trash|update|edit|append|add)\b/i.test(t) ||
    /\b(?:that|the|this)\s+docs?\b/i.test(t);
  if (!followUpShape) return false;
  return historyLooksLikeDomain(history, [
    /\b(?:google\s*)?docs?\b/i,
    /\bdocuments?\b/i,
    /\bcreated .+ in your google docs\b/i,
    /\bsaved —\b/i,
  ]);
}

export { looksDocsRelated };

function wantsDocsTool(text) {
  const t = String(text || "");
  return (
    /\b(create|make|write|start|add|put|append|find|search|open|read|show|get|update|edit|delete|remove|trash)\b/i.test(
      t,
    ) || /\b(google\s*docs?|documents?)\b/i.test(t)
  );
}

async function fetchDocsTools(userId) {
  if (!composio || !userId) return [];

  if (
    docsToolsCache.tools.length > 0 &&
    Date.now() - docsToolsCache.fetchedAt < DOCS_TOOLS_TTL_MS
  ) {
    return docsToolsCache.tools;
  }

  const fetched = await composio.tools.get(String(userId), {
    tools: DOCS_TOOL_SLUGS,
  });
  const tools = Array.isArray(fetched) ? fetched : [];
  docsToolsCache = { fetchedAt: Date.now(), tools };
  return tools;
}

async function hasDocsConnection(userId) {
  return hasActiveDocsConnection(userId);
}

async function resolveDocsConnectedAccountId(userId) {
  const accounts = await composio.connectedAccounts.list({
    userIds: [String(userId)],
    toolkitSlugs: [DOCS_TOOLKIT],
    statuses: ["ACTIVE"],
  });
  return accounts?.items?.[0]?.id || null;
}

async function resolveDriveConnectedAccountId(userId) {
  const accounts = await composio.connectedAccounts.list({
    userIds: [String(userId)],
    toolkitSlugs: ["googledrive"],
    statuses: ["ACTIVE"],
  });
  return accounts?.items?.[0]?.id || null;
}

function extractDocId(data) {
  if (!data || typeof data !== "object") return null;
  const direct =
    data.documentId ||
    data.document_id ||
    data.id ||
    data.docId ||
    data.doc_id ||
    data.document?.documentId ||
    data.document?.id ||
    data.response_data?.documentId ||
    data.response_data?.id ||
    data.response?.documentId ||
    data.response?.id ||
    null;
  if (direct) return direct;

  // Nested Composio wrappers / Drive file payloads.
  for (const key of [
    "data",
    "details",
    "response_data",
    "response",
    "document",
    "file",
  ]) {
    const nested = data[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const found = extractDocId(nested);
      if (found) return found;
    }
  }

  const link =
    data.documentUrl ||
    data.document_url ||
    data.html_url ||
    data.url ||
    data.response_data?.documentUrl ||
    null;
  if (typeof link === "string") {
    const m = link.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
    if (m) return m[1];
  }
  return null;
}

function docDisplayTitle(data, args) {
  return (
    data?.title ||
    data?.document?.title ||
    data?.name ||
    args?.title ||
    args?.name ||
    "that doc"
  );
}

function normalizeDocsToolArguments(slug, args) {
  const out = { ...(args && typeof args === "object" ? args : {}) };

  if (/CREATE_DOCUMENT_MARKDOWN/i.test(String(slug || ""))) {
    if (!out.markdown_text) {
      out.markdown_text =
        out.markdown || out.content || out.text || out.body || "";
    }
    delete out.markdown;
    delete out.content;
    delete out.text;
    delete out.body;
  } else if (/CREATE_DOCUMENT/i.test(String(slug || ""))) {
    if (
      !out.text &&
      (out.markdown_text || out.markdown || out.content || out.body)
    ) {
      out.text = out.markdown_text || out.markdown || out.content || out.body;
    }
  }

  if (/CREATE_DOCUMENT/i.test(String(slug || "")) && !out.title) {
    out.title = "Untitled";
  }

  return out;
}

async function runDocsTool(userId, toolCall) {
  const slug = toolCall?.function?.name;
  if (!slug) throw new Error("docs tool call arrived with no name");

  const args = normalizeDocsToolArguments(slug, parseToolArguments(toolCall));

  if (/GOOGLEDRIVE_TRASH_FILE/i.test(slug)) {
    if (!args.file_id && !args.fileId) {
      args.file_id =
        args.document_id ||
        args.documentId ||
        args.id ||
        args.doc_id ||
        args.docId ||
        null;
    }
  }

  const executeBody = {
    userId: String(userId),
    arguments: args,
    dangerouslySkipVersionCheck: true,
  };

  try {
    const connectedAccountId = /GOOGLEDRIVE_/i.test(slug)
      ? await resolveDriveConnectedAccountId(userId)
      : await resolveDocsConnectedAccountId(userId);
    if (connectedAccountId) {
      executeBody.connectedAccountId = connectedAccountId;
    }
  } catch (err) {
    console.error("Docs/Drive connected-account resolve failed:", err.message);
  }

  console.log(
    "Docs execute:",
    slug,
    "userId=",
    userId,
    "args=",
    JSON.stringify({
      title: args.title,
      document_id: args.document_id || args.documentId || args.id,
      file_id: args.file_id || args.fileId,
      query: args.query,
      markdown_text: args.markdown_text ? "[markdown]" : undefined,
      text: args.text ? String(args.text).slice(0, 80) : undefined,
      append_to_end: args.append_to_end,
    }),
  );

  const result = await composio.tools.execute(slug, executeBody);

  if (result?.successful === false) {
    throw new Error(String(result?.error || "docs tool failed"));
  }

  const data = result?.data ?? {};

  if (/CREATE_DOCUMENT/i.test(slug)) {
    const docId = extractDocId(data);
    if (!docId) {
      // Some Composio payloads omit id but still created — accept title/url.
      const maybeOk =
        data?.title ||
        data?.document?.title ||
        data?.documentUrl ||
        data?.document_url ||
        data?.url;
      if (!maybeOk) {
        console.error(
          "Docs create returned no document id:",
          JSON.stringify(data).slice(0, 500),
        );
        throw new Error("docs tool returned no document confirmation");
      }
      console.warn(
        "Docs create missing id but has title/url — treating as success",
      );
    }
  }

  return data;
}

function fastDocsConfirm(toolCall, data) {
  const slug = toolCall?.function?.name || "";
  const args = parseToolArguments(toolCall);
  const title = docDisplayTitle(data, args);
  if (/CREATE_DOCUMENT/i.test(slug)) {
    return `got it — created ${title} in your google docs`;
  }
  if (/INSERT_TEXT_ACTION|UPDATE_DOCUMENT_MARKDOWN/i.test(slug)) {
    return `updated ${title}`;
  }
  if (/GOOGLEDRIVE_TRASH_FILE/i.test(slug)) {
    return `done — moved that doc to trash`;
  }
  return null;
}

export async function getChatReplyWithDocs(
  userMessage,
  history = [],
  memories = [],
  conversationSummary = null,
  userName = null,
  trackingId = null,
  composioUserId = null,
) {
  try {
    if (!(await hasDocsConnection(composioUserId))) {
      setPendingDocsIntent(composioUserId, userMessage);
      return {
        type: "docs_needs_connect",
        pendingMessage: userMessage,
      };
    }
  } catch (err) {
    console.error("Docs connection precheck failed:", err.message);
    setPendingDocsIntent(composioUserId, userMessage);
    return {
      type: "docs_needs_connect",
      pendingMessage: userMessage,
    };
  }

  if (looksDocsDeleteRelated(userMessage)) {
    try {
      if (!(await hasActiveDriveConnection(composioUserId))) {
        setPendingDocsIntent(composioUserId, userMessage);
        return {
          type: "drive_needs_connect",
          pendingMessage: userMessage,
        };
      }
    } catch (err) {
      console.error("Drive connection precheck failed:", err.message);
      setPendingDocsIntent(composioUserId, userMessage);
      return {
        type: "drive_needs_connect",
        pendingMessage: userMessage,
      };
    }
  }

  let tools = [];
  try {
    tools = await fetchDocsTools(composioUserId);
  } catch (err) {
    console.error("Composio docs tools unavailable:", err.message);
    return DOCS_TROUBLE_REPLY;
  }

  if (tools.length === 0) {
    console.error("Composio returned no Google Docs tools");
    return DOCS_TROUBLE_REPLY;
  }

  const timezone = await resolveReplyTimezone(trackingId);
  let systemContent = appendContextToSystem(SYSTEM_PROMPT + PLAIN_TEXT_SUFFIX, {
    memories,
    conversationSummary,
    userName,
    currentCity: getCurrentCity(trackingId),
    timezone,
  });

  systemContent += `\n\nGoogle Docs — HARD OVERRIDE (beats any earlier "tools / nothing else" line):
- You CAN reach this user's real Google Docs through the tools in this request. Use them for create / search / read / append / update / delete.
- Do NOT say you can't manage their docs. Do NOT invent a local notes feature — Google Docs only.
- Prefer GOOGLEDOCS_CREATE_DOCUMENT when they want a titled doc with plain sentences/paragraphs (pass title + text with the full body in the same call). Prefer GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN only when they ask for markdown formatting (pass title + markdown_text).
- For "create a report/doc about X in N lines" — write those N lines yourself into text/markdown_text and create in one tool call. Do not ask permission.
- Prefer GOOGLEDOCS_SEARCH_DOCUMENTS to find a doc by name, then GET_DOCUMENT_PLAINTEXT / GET_DOCUMENT_BY_ID to read.
- For appending text, prefer GOOGLEDOCS_INSERT_TEXT_ACTION with append_to_end=true when you already have document_id.
- To delete/remove a whole doc: search for it first if needed, then GOOGLEDRIVE_TRASH_FILE with file_id set to that document id (soft delete → trash, recoverable).
- Only fulfill the latest user ask in this turn — don't invent extra docs from older chat.
- If a detail you truly need is missing (e.g. which doc), ask in one short line instead of guessing.
- Never mention tools, functions, APIs, or JSON. Talk about docs the way a friend would.
- Only confirm create after a tool result shows a real document id. Never claim it worked if the tool failed.`;

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
    { role: "user", content: userMessage },
  ];

  let sawToolCall = false;

  for (let round = 0; round < DOCS_MAX_ROUNDS; round++) {
    const lastRound = round === DOCS_MAX_ROUNDS - 1;
    const forceTool = !sawToolCall && !lastRound && wantsDocsTool(userMessage);
    const response = await callLlm(
      messages,
      // Tool rounds need room for title + a useful doc body in one create call.
      lastRound ? 300 : 2000,
      0.4,
      TIMEOUT_MS,
      false,
      trackingId,
      tools,
      lastRound ? "none" : forceTool ? "required" : "auto",
    );
    const toolCalls = response.toolCalls || [];

    if (toolCalls.length === 0) {
      const reply = cleanReply(response.content);
      if (
        isUsableReply(reply) &&
        !looksTruncatedOutput(reply, response.finishReason)
      ) {
        if (!sawToolCall && looksLikeDocsCapabilityRefusal(reply)) {
          return DOCS_TROUBLE_REPLY;
        }
        if (
          !sawToolCall &&
          /\b(delete|remove|trash|update|edit|create|wrote|saved|appended)\b/i.test(
            userMessage,
          ) &&
          /\b(deleted|removed|trashed|updated|created|saved|appended|wrote)\b/i.test(
            reply,
          )
        ) {
          if (!lastRound) continue;
          return DOCS_TROUBLE_REPLY;
        }
        return reply;
      }
      break;
    }

    sawToolCall = true;

    messages.push(assistantToolTurnMessage(response, toolCalls));

    const fastBits = [];
    let allMutatesOk = true;

    for (const toolCall of toolCalls) {
      try {
        const data = await runDocsTool(composioUserId, toolCall);
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify(data).slice(0, 4000),
        });
        const fast = fastDocsConfirm(toolCall, data);
        if (fast) fastBits.push(fast);
        else allMutatesOk = false;
      } catch (err) {
        allMutatesOk = false;
        console.error(
          `Docs tool ${toolCall?.function?.name} failed:`,
          err.message,
        );

        try {
          if (!(await hasDocsConnection(composioUserId))) {
            setPendingDocsIntent(composioUserId, userMessage);
            return {
              type: "docs_needs_connect",
              pendingMessage: userMessage,
            };
          }
          if (
            /GOOGLEDRIVE_/i.test(toolCall?.function?.name || "") &&
            !(await hasActiveDriveConnection(composioUserId))
          ) {
            setPendingDocsIntent(composioUserId, userMessage);
            return {
              type: "drive_needs_connect",
              pendingMessage: userMessage,
            };
          }
        } catch (checkErr) {
          console.error("Docs connection check failed:", checkErr.message);
        }

        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify({
            failed: true,
            note: "This docs action did not go through. Tell the user it didn't work and they can try again shortly. Do not say it succeeded.",
          }),
        });
      }
    }

    if (allMutatesOk && fastBits.length === toolCalls.length) {
      return fastBits.join(" | ");
    }
  }

  return DOCS_TROUBLE_REPLY;
}

const GITHUB_TOOLKIT = "github";

const GITHUB_TOOL_SLUGS = [
  "GITHUB_GET_THE_AUTHENTICATED_USER",
  "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER",
  "GITHUB_GET_A_REPOSITORY",
  "GITHUB_CREATE_AN_ISSUE",
  "GITHUB_CREATE_AN_ISSUE_COMMENT",
  "GITHUB_CLOSE_ISSUE",
  "GITHUB_LIST_PULL_REQUESTS",
  "GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS",
];
const GITHUB_TOOLS_TTL_MS = 30 * 60 * 1000;
const GITHUB_MAX_ROUNDS = 4;
const GITHUB_TROUBLE_REPLY =
  "couldn't get to your github just now — try me again in a bit?";

let githubToolsCache = { fetchedAt: 0, tools: [] };

function looksLikeGithubCapabilityRefusal(text) {
  const t = String(text || "").toLowerCase();
  if (!t.trim()) return false;
  return (
    /can'?t (actually )?(add|create|access|use|reach|touch|edit|manage|see|check|read|view|list|open|close).{0,40}(github|repo|repository|pull request|issue)/.test(
      t,
    ) ||
    /don'?t (actually )?have (access to )?(.{0,20})(github|repo)/.test(t) ||
    /no (way to|access to).{0,40}(github|repo)/.test(t) ||
    /connect (your )?github first/.test(t) ||
    (/\bgithub\b/.test(t) && /from the (bot )?menu/.test(t))
  );
}

const GITHUB_HINTS = [
  /\bgithub\b/i,
  /\brepos?(?:itory|itories)?\b/i,
  /\bpull\s*requests?\b/i,
  /\bprs?\b/i,
  /\b(?:create|open|file)\b.{0,30}\bissues?\b.{0,40}\b(?:on|in|for)\b/i,
  /\b(?:create|open|file)\b.{0,20}\b(?:a\s+)?(?:github\s+)?issues?\b/i,
  /\b(?:close|comment on)\b.{0,30}\bissues?\b/i,
  /\b(?:list|show|see|check|find|search)\b.{0,30}\b(?:my\s+)?(?:github\s+)?(?:repos?|issues?|prs?|pull\s*requests?)\b/i,
  /\bwhat(?:'?s| are)\b.{0,30}\b(?:my\s+)?(?:github\s+)?(?:repos?|issues?|prs?)\b/i,
];

function looksGithubRelated(text, history = []) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;

  // Emotional "i have issues" / bare feelings — not GitHub.
  if (
    /\b(?:i have|having|personal|mental health)\b.{0,20}\bissues?\b/i.test(
      trimmed,
    ) &&
    !/\b(github|repo|repository|pr|pull)\b/i.test(trimmed)
  ) {
    return false;
  }

  if (
    /\b(calend[ae]r|appoin\w*ment|meeting|g-?cal)\b/i.test(trimmed) &&
    !/\b(github|repo|repository|pr|pull\s*request)\b/i.test(trimmed)
  ) {
    return false;
  }
  if (
    /\b(task|todo|to-?do|checklist)\b/i.test(trimmed) &&
    !/\b(github|repo|repository|pr|pull\s*request)\b/i.test(trimmed)
  ) {
    return false;
  }
  if (
    /\b(google\s*docs?|documents?)\b/i.test(trimmed) &&
    !/\b(github|repo|repository)\b/i.test(trimmed)
  ) {
    return false;
  }

  // Bare "issue" without github/repo/PR context — skip.
  if (
    /\bissues?\b/i.test(trimmed) &&
    !/\b(github|repo|repository|pr|pull|create|open|file|close|comment)\b/i.test(
      trimmed,
    )
  ) {
    return false;
  }

  if (GITHUB_HINTS.some((pattern) => pattern.test(trimmed))) return true;
  return looksGithubFollowUp(trimmed, history);
}

function looksGithubFollowUp(text, history = []) {
  const t = String(text || "").trim();
  if (!t) return false;
  const followUpShape =
    /^(yes|yeah|yep|yup|ok|okay|sure)\b/i.test(t) ||
    /\b(?:close|comment|delete|update)\b/i.test(t) ||
    /\b(?:that|the|this)\s+(?:issue|pr|pull)\b/i.test(t);
  if (!followUpShape) return false;
  return historyLooksLikeDomain(history, [
    /\bgithub\b/i,
    /\brepos?(?:itory|itories)?\b/i,
    /\bissue\b/i,
    /\bpull\s*request\b/i,
    /\bopened issue\b/i,
  ]);
}

export { looksGithubRelated };

function wantsGithubTool(text) {
  const t = String(text || "");
  return (
    /\b(create|open|file|list|show|see|check|find|search|close|comment|get)\b/i.test(
      t,
    ) || /\b(github|repos?|repository|issue|pr|pull\s*request)\b/i.test(t)
  );
}

async function fetchGithubTools(userId) {
  if (!composio || !userId) return [];

  if (
    githubToolsCache.tools.length > 0 &&
    Date.now() - githubToolsCache.fetchedAt < GITHUB_TOOLS_TTL_MS
  ) {
    return githubToolsCache.tools;
  }

  const fetched = await composio.tools.get(String(userId), {
    tools: GITHUB_TOOL_SLUGS,
  });
  const tools = Array.isArray(fetched) ? fetched : [];
  githubToolsCache = { fetchedAt: Date.now(), tools };
  return tools;
}

async function hasGithubConnection(userId) {
  return hasActiveGithubConnection(userId);
}

async function resolveGithubConnectedAccountId(userId) {
  const accounts = await composio.connectedAccounts.list({
    userIds: [String(userId)],
    toolkitSlugs: [GITHUB_TOOLKIT],
    statuses: ["ACTIVE"],
  });
  return accounts?.items?.[0]?.id || null;
}

function extractGithubIssueNumber(data) {
  if (!data || typeof data !== "object") return null;
  return (
    data.number ||
    data.issue?.number ||
    data.response_data?.number ||
    data.response?.number ||
    null
  );
}

function extractGithubRepoArray(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  for (const key of [
    "repositories",
    "repos",
    "items",
    "data",
    "details",
    "response_data",
    "response",
  ]) {
    const v = data[key];
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") {
      const nested = extractGithubRepoArray(v);
      if (nested.length) return nested;
    }
  }
  return [];
}

function compactGithubRepos(repos) {
  return (Array.isArray(repos) ? repos : [])
    .filter((r) => r && typeof r === "object")
    .map((r) => ({
      full_name: r.full_name || r.fullName || r.name || null,
      name: r.name || null,
      private: Boolean(r.private),
      description: r.description ? String(r.description).slice(0, 120) : null,
      html_url: r.html_url || r.htmlUrl || r.url || null,
    }))
    .filter((r) => r.full_name || r.name);
}

function compactGithubToolData(slug, data) {
  if (
    /LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER/i.test(String(slug || ""))
  ) {
    const repositories = compactGithubRepos(extractGithubRepoArray(data));
    return {
      count: repositories.length,
      may_have_more: Boolean(data?.may_have_more),
      repositories,
      note: "Use count as the number of repos returned. Do not invent a different total. If may_have_more is true, say you are showing the first count and there may be more.",
    };
  }

  if (/GET_THE_AUTHENTICATED_USER/i.test(String(slug || ""))) {
    const u = data?.response_data || data?.response || data?.data || data || {};
    const publicRepos = Number(u.public_repos ?? u.publicRepos ?? 0) || 0;
    const ownedPrivate =
      Number(u.owned_private_repos ?? u.ownedPrivateRepos ?? 0) || 0;
    const totalPrivate =
      Number(u.total_private_repos ?? u.totalPrivateRepos ?? ownedPrivate) || 0;
    return {
      login: u.login || null,
      name: u.name || null,
      public_repos: publicRepos,
      owned_private_repos: ownedPrivate,
      total_private_repos: totalPrivate,
      owned_repos_total: publicRepos + ownedPrivate,
      note: "owned_repos_total is public_repos + owned_private_repos (repos this user owns). Do not confuse with collaborator-only repos.",
    };
  }

  return data;
}

function normalizeGithubToolArguments(slug, args) {
  const out = { ...(args && typeof args === "object" ? args : {}) };
  if (
    /LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER/i.test(String(slug || ""))
  ) {
    // Default API page size is 30 — without this the model often under-counts.
    const per = Number(out.per_page ?? out.perPage);
    out.per_page = Number.isFinite(per) && per > 0 ? Math.min(per, 100) : 100;
    if (!out.type) out.type = "all";
    if (!out.page) out.page = 1;
  }
  return out;
}

async function runGithubTool(userId, toolCall) {
  const slug = toolCall?.function?.name;
  if (!slug) throw new Error("github tool call arrived with no name");

  const args = normalizeGithubToolArguments(slug, parseToolArguments(toolCall));

  let connectedAccountId = null;
  try {
    connectedAccountId = await resolveGithubConnectedAccountId(userId);
  } catch (err) {
    console.error("Github connected-account resolve failed:", err.message);
  }

  async function executeOnce(pageArgs) {
    const executeBody = {
      userId: String(userId),
      arguments: pageArgs,
      dangerouslySkipVersionCheck: true,
    };
    if (connectedAccountId) {
      executeBody.connectedAccountId = connectedAccountId;
    }

    console.log(
      "Github execute:",
      slug,
      "userId=",
      userId,
      "args=",
      JSON.stringify({
        owner: pageArgs.owner,
        repo: pageArgs.repo,
        title: pageArgs.title,
        issue_number: pageArgs.issue_number || pageArgs.issueNumber,
        body: pageArgs.body ? String(pageArgs.body).slice(0, 80) : undefined,
        q: pageArgs.q || pageArgs.query,
        state: pageArgs.state,
        type: pageArgs.type,
        per_page: pageArgs.per_page,
        page: pageArgs.page,
      }),
    );

    const result = await composio.tools.execute(slug, executeBody);
    if (result?.successful === false) {
      throw new Error(String(result?.error || "github tool failed"));
    }
    return result?.data ?? {};
  }

  // Paginate list-repos so "how many repos" isn't stuck on the first 30/100.
  if (/LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER/i.test(slug)) {
    const perPage = Number(args.per_page) || 100;
    const all = [];
    let mayHaveMore = false;
    const maxPages = 5;
    for (let page = 1; page <= maxPages; page++) {
      const data = await executeOnce({ ...args, per_page: perPage, page });
      const batch = extractGithubRepoArray(data);
      all.push(...batch);
      if (batch.length < perPage) {
        mayHaveMore = false;
        break;
      }
      if (page === maxPages) {
        mayHaveMore = true;
      }
    }
    return compactGithubToolData(slug, {
      repositories: all,
      may_have_more: mayHaveMore,
    });
  }

  const data = await executeOnce(args);

  if (/CREATE_AN_ISSUE$/i.test(slug) || /CREATE_AN_ISSUE[^_]/i.test(slug)) {
    const num = extractGithubIssueNumber(data);
    if (!num && !data.html_url && !data.url) {
      console.error(
        "Github create issue returned no confirmation:",
        JSON.stringify(data).slice(0, 500),
      );
      throw new Error("github tool returned no issue confirmation");
    }
  }

  return compactGithubToolData(slug, data);
}

function fastGithubConfirm(toolCall, data) {
  const slug = toolCall?.function?.name || "";
  const args = parseToolArguments(toolCall);
  const title = args.title || data?.title || "that";
  const num = extractGithubIssueNumber(data);
  if (/CREATE_AN_ISSUE$/i.test(slug) || /GITHUB_CREATE_AN_ISSUE$/i.test(slug)) {
    return num
      ? `got it — opened issue #${num}: ${title}`
      : `got it — opened issue: ${title}`;
  }
  if (/CREATE_AN_ISSUE_COMMENT/i.test(slug)) {
    return `done — commented on that issue`;
  }
  if (/CLOSE_ISSUE/i.test(slug)) {
    return `done — closed that issue`;
  }
  return null;
}

export async function getChatReplyWithGithub(
  userMessage,
  history = [],
  memories = [],
  conversationSummary = null,
  userName = null,
  trackingId = null,
  composioUserId = null,
) {
  try {
    if (!(await hasGithubConnection(composioUserId))) {
      setPendingGithubIntent(composioUserId, userMessage);
      return {
        type: "github_needs_connect",
        pendingMessage: userMessage,
      };
    }
  } catch (err) {
    console.error("Github connection precheck failed:", err.message);
    setPendingGithubIntent(composioUserId, userMessage);
    return {
      type: "github_needs_connect",
      pendingMessage: userMessage,
    };
  }

  let tools = [];
  try {
    tools = await fetchGithubTools(composioUserId);
  } catch (err) {
    console.error("Composio github tools unavailable:", err.message);
    return GITHUB_TROUBLE_REPLY;
  }

  if (tools.length === 0) {
    console.error("Composio returned no GitHub tools");
    return GITHUB_TROUBLE_REPLY;
  }

  const timezone = await resolveReplyTimezone(trackingId);
  let systemContent = appendContextToSystem(SYSTEM_PROMPT + PLAIN_TEXT_SUFFIX, {
    memories,
    conversationSummary,
    userName,
    currentCity: getCurrentCity(trackingId),
    timezone,
  });

  systemContent += `\n\nGitHub — HARD OVERRIDE (beats any earlier "tools / nothing else" line):
- You CAN reach this user's real GitHub through the tools in this request. Use them for repos / issues / PRs.
- Do NOT say you can't manage their github. Do NOT invent fake repos or issue numbers.
- Prefer GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER for "my repos" / "how many repos". Prefer GITHUB_GET_THE_AUTHENTICATED_USER when they only want owned-repo totals (owned_repos_total). Prefer GITHUB_CREATE_AN_ISSUE for new issues (need owner + repo + title), GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS to find issues/PRs.
- For list-repos tool results: the count field is the real number returned — never invent or round a different total. If may_have_more is true, say there may be more beyond that count. Name a few repos; don't dump every name if the list is long.
- For CREATE_AN_ISSUE you need owner and repo — if missing, ask in one short line.
- Only fulfill the latest user ask in this turn.
- Never mention tools, functions, APIs, or JSON. Talk about github the way a friend would.
- Only confirm create after a tool result shows a real issue number or url. Never claim it worked if the tool failed.`;

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
    { role: "user", content: userMessage },
  ];

  let sawToolCall = false;

  for (let round = 0; round < GITHUB_MAX_ROUNDS; round++) {
    const lastRound = round === GITHUB_MAX_ROUNDS - 1;
    const forceTool =
      !sawToolCall && !lastRound && wantsGithubTool(userMessage);
    const response = await callLlm(
      messages,
      lastRound ? 220 : 500,
      0.4,
      TIMEOUT_MS,
      false,
      trackingId,
      tools,
      lastRound ? "none" : forceTool ? "required" : "auto",
    );
    const toolCalls = response.toolCalls || [];

    if (toolCalls.length === 0) {
      const reply = cleanReply(response.content);
      if (
        isUsableReply(reply) &&
        !looksTruncatedOutput(reply, response.finishReason)
      ) {
        if (!sawToolCall && looksLikeGithubCapabilityRefusal(reply)) {
          return GITHUB_TROUBLE_REPLY;
        }
        if (
          !sawToolCall &&
          /\b(create|open|close|comment|delete)\b/i.test(userMessage) &&
          /\b(created|opened|closed|commented|deleted)\b/i.test(reply)
        ) {
          if (!lastRound) continue;
          return GITHUB_TROUBLE_REPLY;
        }
        return reply;
      }
      break;
    }

    sawToolCall = true;

    messages.push(assistantToolTurnMessage(response, toolCalls));

    const fastBits = [];
    let allMutatesOk = true;

    for (const toolCall of toolCalls) {
      try {
        const data = await runGithubTool(composioUserId, toolCall);
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          // Compact list payloads already; still cap so huge pages can't blow context.
          content: JSON.stringify(data).slice(0, 12000),
        });
        const fast = fastGithubConfirm(toolCall, data);
        if (fast) fastBits.push(fast);
        else allMutatesOk = false;
      } catch (err) {
        allMutatesOk = false;
        console.error(
          `Github tool ${toolCall?.function?.name} failed:`,
          err.message,
        );

        try {
          if (!(await hasGithubConnection(composioUserId))) {
            setPendingGithubIntent(composioUserId, userMessage);
            return {
              type: "github_needs_connect",
              pendingMessage: userMessage,
            };
          }
        } catch (checkErr) {
          console.error("Github connection check failed:", checkErr.message);
        }

        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify({
            failed: true,
            note: "This github action did not go through. Tell the user it didn't work and they can try again shortly. Do not say it succeeded.",
          }),
        });
      }
    }

    if (allMutatesOk && fastBits.length === toolCalls.length) {
      return fastBits.join(" | ");
    }
  }

  return GITHUB_TROUBLE_REPLY;
}

const DRIVE_TOOL_SLUGS = [
  "GOOGLEDRIVE_FIND_FILE",
  "GOOGLEDRIVE_GET_FILE_METADATA",
  "GOOGLEDRIVE_CREATE_FOLDER",
  "GOOGLEDRIVE_CREATE_FILE_FROM_TEXT",
  "GOOGLEDRIVE_COPY_FILE_ADVANCED",
  "GOOGLEDRIVE_MOVE_FILE",
  "GOOGLEDRIVE_TRASH_FILE",
  "GOOGLEDRIVE_UNTRASH_FILE",
  "GOOGLEDRIVE_CREATE_PERMISSION",
];
const DRIVE_TOOLS_TTL_MS = 30 * 60 * 1000;
const DRIVE_MAX_ROUNDS = 4;
const DRIVE_TROUBLE_REPLY =
  "couldn't get to your google drive just now — try me again in a bit?";

let driveToolsCache = { fetchedAt: 0, tools: [] };

function looksLikeDriveCapabilityRefusal(text) {
  const t = String(text || "").toLowerCase();
  if (!t.trim()) return false;
  return (
    /can'?t (actually )?(access|use|reach|touch|see|check|manage|find|share|move|delete|create).{0,40}(drive|file|folder)/.test(
      t,
    ) ||
    /don'?t (actually )?have (access to )?(.{0,20})(drive|files?)/.test(t) ||
    /connect (your )?(google )?drive first/.test(t)
  );
}

const DRIVE_HINTS = [
  /\bgoogle\s*drive\b/i,
  /\bmy\s*drive\b/i,
  // "find my resume in drive" / "save this to drive" — catch drive as destination/source.
  /\b(?:in|on|from|to|into)\s+(?:my\s+)?(?:google\s*)?drive\b/i,
  /\b(?:create|make|new)\b.{0,30}\bfolder\b/i,
  /\b(?:create|make|new|save)\b.{0,40}\b(?:text\s+)?(?:file|note)\b.{0,40}\bdrive\b/i,
  /\b(?:move|copy)\b.{0,40}\b(?:file|folder)\b/i,
  /\bshare\b.{0,40}\b(?:file|folder)\b/i,
  /\b(?:share|permission|access)\b.{0,40}\bwith\b.{0,40}\S+@\S+/i,
  // "trash" is Drive-specific; plain "delete file" needs drive context.
  /\btrash\b.{0,40}\b(?:file|folder)\b/i,
  /\b(?:file|folder)\b.{0,40}\btrash\b/i,
  /\b(?:delete|remove)\b.{0,40}\b(?:file|folder)\b.{0,40}\bdrive\b/i,
  /\b(?:delete|remove)\b.{0,40}\bdrive\b.{0,40}\b(?:file|folder)\b/i,
  /\b(?:restore|recover|untrash)\b.{0,40}\b(?:file|folder|trash)\b/i,
  /\b(?:find|search|list|show)\b.{0,40}\b(?:my\s+)?(?:google\s*)?drive\b/i,
  /\b(?:find|search|list|show)\b.{0,40}\b(?:files?|folders?)\b.{0,40}\bdrive\b/i,
  /\b(?:find|search|list|show)\b.{0,40}\bdrive\b.{0,40}\b(?:files?|folders?)\b/i,
  /\bwhat files?\b.{0,40}\bin my drive\b/i,
  /\blink (?:to|for)\b.{0,30}\b(?:file|folder)\b.{0,30}\bdrive\b/i,
];

function looksDriveRelated(text, history = []) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;

  if (
    /\b(calend[ae]r|appoin\w*ment|meeting|g-?cal)\b/i.test(trimmed) &&
    !/\b(drive|folder)\b/i.test(trimmed)
  ) {
    return false;
  }
  if (
    /\b(task|todo|to-?do|checklist)\b/i.test(trimmed) &&
    !/\b(drive|folder)\b/i.test(trimmed)
  ) {
    return false;
  }
  if (
    /\b(github|repo|repository|pull\s*requests?|prs?)\b/i.test(trimmed) &&
    !/\b(drive|folder)\b/i.test(trimmed)
  ) {
    return false;
  }
  // Bare "document(s)" / google docs belongs to the Docs flow.
  if (
    /\b(google\s*docs?|documents?)\b/i.test(trimmed) &&
    !/\b(drive|folder)\b/i.test(trimmed)
  ) {
    return false;
  }

  if (DRIVE_HINTS.some((pattern) => pattern.test(trimmed))) return true;
  return looksDriveFollowUp(trimmed, history);
}

function looksDriveFollowUp(text, history = []) {
  const t = String(text || "").trim();
  if (!t) return false;
  const followUpShape =
    /^(yes|yeah|yep|yup|ok|okay|sure)\b/i.test(t) ||
    /\b(?:move|copy|share|trash|delete|remove|restore|rename)\b/i.test(t) ||
    /\b(?:that|the|this)\s+(?:file|folder)\b/i.test(t);
  if (!followUpShape) return false;
  return historyLooksLikeDomain(history, [
    /\b(?:google\s*)?drive\b/i,
    /\bfolder\b/i,
    /\bfile\b/i,
    /\bcreated the .+ folder\b/i,
    /\bsaved .+ to your drive\b/i,
  ]);
}

export { looksDriveRelated };

function wantsDriveTool(text) {
  const t = String(text || "");
  return (
    /\b(create|make|new|find|search|list|show|move|copy|share|trash|delete|remove|restore|recover|get|link)\b/i.test(
      t,
    ) || /\b(drive|folder|files?)\b/i.test(t)
  );
}

async function fetchDriveTools(userId) {
  if (!composio || !userId) return [];

  if (
    driveToolsCache.tools.length > 0 &&
    Date.now() - driveToolsCache.fetchedAt < DRIVE_TOOLS_TTL_MS
  ) {
    return driveToolsCache.tools;
  }

  const fetched = await composio.tools.get(String(userId), {
    tools: DRIVE_TOOL_SLUGS,
  });
  const tools = Array.isArray(fetched) ? fetched : [];
  driveToolsCache = { fetchedAt: Date.now(), tools };
  return tools;
}

async function hasDriveConnection(userId) {
  return hasActiveDriveConnection(userId);
}

function extractDriveFileArray(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  for (const key of [
    "files",
    "items",
    "data",
    "details",
    "response_data",
    "response",
  ]) {
    const v = data[key];
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") {
      const nested = extractDriveFileArray(v);
      if (nested.length) return nested;
    }
  }
  return [];
}

function compactDriveFiles(files) {
  return (Array.isArray(files) ? files : [])
    .filter((f) => f && typeof f === "object")
    .map((f) => ({
      id: f.id || null,
      name: f.name || null,
      mimeType: f.mimeType || f.mime_type || null,
      is_folder:
        (f.mimeType || f.mime_type) === "application/vnd.google-apps.folder",
      webViewLink: f.webViewLink || f.web_view_link || f.url || null,
      modifiedTime: f.modifiedTime || f.modified_time || null,
    }))
    .filter((f) => f.id || f.name);
}

function extractDriveFileId(data) {
  if (!data || typeof data !== "object") return null;
  const direct =
    data.id ||
    data.fileId ||
    data.file_id ||
    data.file?.id ||
    data.response_data?.id ||
    data.response?.id ||
    null;
  if (direct) return direct;
  for (const key of ["data", "details", "response_data", "response", "file"]) {
    const nested = data[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const found = extractDriveFileId(nested);
      if (found) return found;
    }
  }
  return null;
}

function driveDisplayName(data, args) {
  return data?.name || data?.file?.name || args?.file_name || args?.name || "that";
}

function compactDriveToolData(slug, data) {
  if (/GOOGLEDRIVE_FIND_FILE/i.test(String(slug || ""))) {
    const files = compactDriveFiles(extractDriveFileArray(data));
    return {
      count: files.length,
      files,
      note: "Use count as the number of files/folders found. Do not invent a different total.",
    };
  }
  return data;
}

function normalizeDriveToolArguments(slug, args) {
  const out = { ...(args && typeof args === "object" ? args : {}) };
  const s = String(slug || "");

  // Composio schemas mix file_id / fileId across drive tools — accept
  // whichever the model gives us and send the one the tool actually expects.
  const fileId =
    out.file_id ||
    out.fileId ||
    out.id ||
    out.document_id ||
    out.documentId ||
    null;

  if (
    /GOOGLEDRIVE_GET_FILE_METADATA|GOOGLEDRIVE_COPY_FILE_ADVANCED/i.test(s)
  ) {
    if (fileId && !out.fileId) out.fileId = fileId;
    delete out.file_id;
  } else if (
    /GOOGLEDRIVE_(TRASH_FILE|UNTRASH_FILE|MOVE_FILE|CREATE_PERMISSION)/i.test(
      s,
    )
  ) {
    if (fileId && !out.file_id) out.file_id = fileId;
    delete out.fileId;
  }

  if (/GOOGLEDRIVE_CREATE_FILE_FROM_TEXT/i.test(s)) {
    if (
      !out.text_content &&
      (out.text || out.content || out.body || out.markdown)
    ) {
      out.text_content = out.text || out.content || out.body || out.markdown;
    }
    if (!out.file_name) {
      out.file_name = out.name || out.title || "Untitled";
    }
    delete out.text;
    delete out.content;
    delete out.body;
    delete out.markdown;
  }

  if (/GOOGLEDRIVE_CREATE_FOLDER/i.test(s) && !out.name) {
    out.name = out.title || out.folder_name || "Untitled folder";
  }

  if (/GOOGLEDRIVE_CREATE_PERMISSION/i.test(s)) {
    if (!out.email_address && out.email) out.email_address = out.email;
    if (!out.type) out.type = out.email_address ? "user" : "anyone";
    if (!out.role) out.role = "reader";
  }

  // MOVE_FILE: accept destination aliases → add_parents.
  if (/GOOGLEDRIVE_MOVE_FILE/i.test(s)) {
    if (
      !out.add_parents &&
      (out.parent_id || out.parentId || out.folder_id || out.destination)
    ) {
      out.add_parents =
        out.parent_id || out.parentId || out.folder_id || out.destination;
    }
  }

  return out;
}

async function runDriveTool(userId, toolCall) {
  const slug = toolCall?.function?.name;
  if (!slug) throw new Error("drive tool call arrived with no name");

  const args = normalizeDriveToolArguments(slug, parseToolArguments(toolCall));

  const executeBody = {
    userId: String(userId),
    arguments: args,
    dangerouslySkipVersionCheck: true,
  };

  try {
    const connectedAccountId = await resolveDriveConnectedAccountId(userId);
    if (connectedAccountId) {
      executeBody.connectedAccountId = connectedAccountId;
    }
  } catch (err) {
    console.error("Drive connected-account resolve failed:", err.message);
  }

  console.log(
    "Drive execute:",
    slug,
    "userId=",
    userId,
    "args=",
    JSON.stringify({
      q: args.q,
      name: args.name,
      file_name: args.file_name,
      file_id: args.file_id || args.fileId,
      parent_id: args.parent_id,
      email_address: args.email_address,
    }),
  );
  const result = await composio.tools.execute(slug, executeBody);
  if (result?.successful === false) {
    throw new Error(String(result?.error || "drive tool failed"));
  }
  const data = result?.data ?? {};

  if (
    /GOOGLEDRIVE_CREATE_FOLDER|GOOGLEDRIVE_CREATE_FILE_FROM_TEXT|GOOGLEDRIVE_COPY_FILE_ADVANCED/i.test(
      slug,
    )
  ) {
    const id = extractDriveFileId(data);
    if (!id && !data?.name && !data?.webViewLink) {
      console.error(
        "Drive create/copy returned no confirmation:",
        JSON.stringify(data).slice(0, 500),
      );
      throw new Error("drive tool returned no confirmation");
    }
  }

  // Soft-delete often returns empty body — treat as success when execute said ok.
  if (/GOOGLEDRIVE_(TRASH_FILE|UNTRASH_FILE)/i.test(slug)) {
    return {
      ...(data && typeof data === "object" ? data : {}),
      ok: true,
      trashed: /TRASH_FILE/i.test(slug) && !/UNTRASH/i.test(slug),
    };
  }

  return compactDriveToolData(slug, data);
}

function fastDriveConfirm(toolCall, data) {
  const slug = toolCall?.function?.name || "";
  const args = parseToolArguments(toolCall);
  const name = driveDisplayName(data, args);
  if (/GOOGLEDRIVE_CREATE_FOLDER/i.test(slug)) {
    return `done — created the "${name}" folder in your drive`;
  }
  if (/GOOGLEDRIVE_CREATE_FILE_FROM_TEXT/i.test(slug)) {
    return `done — saved "${name}" to your drive`;
  }
  if (/GOOGLEDRIVE_COPY_FILE_ADVANCED/i.test(slug)) {
    return `done — made a copy of ${name}`;
  }
  if (/GOOGLEDRIVE_MOVE_FILE/i.test(slug)) {
    return `done — moved that file`;
  }
  if (/GOOGLEDRIVE_TRASH_FILE/i.test(slug)) {
    return `done — moved that to trash`;
  }
  if (/GOOGLEDRIVE_UNTRASH_FILE/i.test(slug)) {
    return `done — restored that from trash`;
  }
  if (/GOOGLEDRIVE_CREATE_PERMISSION/i.test(slug)) {
    return `done — shared that`;
  }
  return null;
}

export async function getChatReplyWithDrive(
  userMessage,
  history = [],
  memories = [],
  conversationSummary = null,
  userName = null,
  trackingId = null,
  composioUserId = null,
) {
  try {
    if (!(await hasDriveConnection(composioUserId))) {
      setPendingDriveIntent(composioUserId, userMessage);
      return {
        type: "gdrive_needs_connect",
        pendingMessage: userMessage,
      };
    }
  } catch (err) {
    console.error("Drive connection precheck failed:", err.message);
    setPendingDriveIntent(composioUserId, userMessage);
    return {
      type: "gdrive_needs_connect",
      pendingMessage: userMessage,
    };
  }

  let tools = [];
  try {
    tools = await fetchDriveTools(composioUserId);
  } catch (err) {
    console.error("Composio drive tools unavailable:", err.message);
    return DRIVE_TROUBLE_REPLY;
  }

  if (tools.length === 0) {
    console.error("Composio returned no Google Drive tools");
    return DRIVE_TROUBLE_REPLY;
  }

  const timezone = await resolveReplyTimezone(trackingId);
  let systemContent = appendContextToSystem(SYSTEM_PROMPT + PLAIN_TEXT_SUFFIX, {
    memories,
    conversationSummary,
    userName,
    currentCity: getCurrentCity(trackingId),
    timezone,
  });

  systemContent += `\n\nGoogle Drive — HARD OVERRIDE (beats any earlier "tools / nothing else" line):
- You CAN reach this user's real Google Drive through the tools in this request. Use them for finding files/folders, creating folders or text notes, copying, moving, sharing, trashing, and restoring.
- Do NOT say you can't manage their drive. Do NOT invent fake files, folders, or links.
- Prefer GOOGLEDRIVE_FIND_FILE with q like "name contains 'X'" to locate a file or folder id before acting on it (move / copy / trash / untrash / share / metadata). To find only folders add "mimeType='application/vnd.google-apps.folder'" to q.
- Use GOOGLEDRIVE_CREATE_FOLDER for new folders, GOOGLEDRIVE_CREATE_FILE_FROM_TEXT for a new plain text note/file (pass file_name + text_content — write the actual content yourself, don't ask permission for short notes).
- Use GOOGLEDRIVE_COPY_FILE_ADVANCED with fileId to duplicate a file (optional name for the copy).
- Use GOOGLEDRIVE_MOVE_FILE with add_parents set to the destination folder id (and remove_parents set to the old parent id if known) to move a file.
- Use GOOGLEDRIVE_CREATE_PERMISSION with file_id + email_address + role ("reader" or "writer") to share a file with someone.
- Use GOOGLEDRIVE_TRASH_FILE to delete (soft, recoverable) and GOOGLEDRIVE_UNTRASH_FILE to restore.
- For find-file results: the count field is the real number returned — never invent a different total. Name a few by title; don't dump a huge list.
- Only fulfill the latest user ask in this turn.
- Never mention tools, functions, APIs, or JSON. Talk about drive the way a friend would.
- Only confirm an action after a tool result actually confirms it. Never claim it worked if the tool failed.`;

  const messages = [
    { role: "system", content: systemContent },
    ...sanitizeHistory(history),
    { role: "user", content: userMessage },
  ];

  let sawToolCall = false;

  for (let round = 0; round < DRIVE_MAX_ROUNDS; round++) {
    const lastRound = round === DRIVE_MAX_ROUNDS - 1;
    const forceTool =
      !sawToolCall && !lastRound && wantsDriveTool(userMessage);
    const response = await callLlm(
      messages,
      lastRound ? 220 : 800,
      0.4,
      TIMEOUT_MS,
      false,
      trackingId,
      tools,
      lastRound ? "none" : forceTool ? "required" : "auto",
    );
    const toolCalls = response.toolCalls || [];

    if (toolCalls.length === 0) {
      const reply = cleanReply(response.content);
      if (
        isUsableReply(reply) &&
        !looksTruncatedOutput(reply, response.finishReason)
      ) {
        if (!sawToolCall && looksLikeDriveCapabilityRefusal(reply)) {
          return DRIVE_TROUBLE_REPLY;
        }
        if (
          !sawToolCall &&
          /\b(create|make|move|copy|share|trash|delete|remove|restore)\b/i.test(
            userMessage,
          ) &&
          /\b(created|moved|copied|shared|trashed|deleted|removed|restored|saved)\b/i.test(
            reply,
          )
        ) {
          if (!lastRound) continue;
          return DRIVE_TROUBLE_REPLY;
        }
        return reply;
      }
      break;
    }

    sawToolCall = true;

    messages.push(assistantToolTurnMessage(response, toolCalls));

    const fastBits = [];
    let allMutatesOk = true;

    for (const toolCall of toolCalls) {
      try {
        const data = await runDriveTool(composioUserId, toolCall);
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify(data).slice(0, 12000),
        });
        const fast = fastDriveConfirm(toolCall, data);
        if (fast) fastBits.push(fast);
        else allMutatesOk = false;
      } catch (err) {
        allMutatesOk = false;
        console.error(
          `Drive tool ${toolCall?.function?.name} failed:`,
          err.message,
        );

        try {
          if (!(await hasDriveConnection(composioUserId))) {
            setPendingDriveIntent(composioUserId, userMessage);
            return {
              type: "gdrive_needs_connect",
              pendingMessage: userMessage,
            };
          }
        } catch (checkErr) {
          console.error("Drive connection check failed:", checkErr.message);
        }

        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify({
            failed: true,
            note: "This drive action did not go through. Tell the user it didn't work and they can try again shortly. Do not say it succeeded.",
          }),
        });
      }
    }

    if (allMutatesOk && fastBits.length === toolCalls.length) {
      return fastBits.join(" | ");
    }
  }

  return DRIVE_TROUBLE_REPLY;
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
    case "search_location_needed":
      return `User wants live info (${event.topic || "weather"}) but didn't say which city or place. Ask which city — one short line, naturally. Do NOT pretend you looked it up.`;
    case "search_failed":
      return "A web search failed (weather/live info). Say you couldn't pull it up right now and they can try again in a moment — brief, not robotic.";
    case "routing_unclear":
      return "You didn't quite understand their message. Ask them to rephrase or respond naturally to what you can gather.";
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
  // Telegram user id (ctx.from.id). Used only for Composio — not chat.id.
  composioUserId = null,
) {
  // Calendar + Tasks in one ask (e.g. "dentist friday 5pm, remind me the day before").
  // Run calendar first, then tasks, and return one combined confirmation.
  if (
    looksCalendarRelated(userMessage, history) &&
    looksTasksRelated(userMessage, history)
  ) {
    if (!composio) {
      console.error("Calendar+Tasks request skipped: COMPOSIO_API_KEY is missing");
      return { type: "chat", reply: CALENDAR_TROUBLE_REPLY };
    }
    if (!composioUserId) {
      console.error("Calendar+Tasks request skipped: Telegram from.id is missing");
      return { type: "chat", reply: CALENDAR_TROUBLE_REPLY };
    }
    try {
      const calendarReply = await getChatReplyWithCalendar(
        userMessage,
        history,
        memories,
        conversationSummary,
        userName,
        trackingId,
        composioUserId,
      );
      if (
        calendarReply &&
        typeof calendarReply === "object" &&
        calendarReply.type === "calendar_needs_connect"
      ) {
        return calendarReply;
      }

      const tasksReply = await getChatReplyWithTasks(
        userMessage,
        history,
        memories,
        conversationSummary,
        userName,
        trackingId,
        composioUserId,
      );
      if (
        tasksReply &&
        typeof tasksReply === "object" &&
        tasksReply.type === "tasks_needs_connect"
      ) {
        return tasksReply;
      }

      const combined = joinUniqueToolReplies([calendarReply, tasksReply]);
      if (combined) return { type: "chat", reply: combined };
      return {
        type: "chat",
        reply: calendarReply || tasksReply || CALENDAR_TROUBLE_REPLY,
      };
    } catch (err) {
      console.error("Calendar+Tasks reply failed:", err.message);
      return { type: "chat", reply: CALENDAR_TROUBLE_REPLY };
    }
  }

  // Tasks / Docs / Calendar skip JSON routing so tool calls work.
  // Priority: Tasks → Docs → GitHub → Drive → Calendar.
  if (looksTasksRelated(userMessage, history)) {
    if (!composio) {
      console.error("Tasks request skipped: COMPOSIO_API_KEY is missing");
      return { type: "chat", reply: TASKS_TROUBLE_REPLY };
    }
    if (!composioUserId) {
      console.error("Tasks request skipped: Telegram from.id is missing");
      return { type: "chat", reply: TASKS_TROUBLE_REPLY };
    }
    try {
      const tasksReply = await getChatReplyWithTasks(
        userMessage,
        history,
        memories,
        conversationSummary,
        userName,
        trackingId,
        composioUserId,
      );
      if (
        tasksReply &&
        typeof tasksReply === "object" &&
        tasksReply.type === "tasks_needs_connect"
      ) {
        return tasksReply;
      }
      return { type: "chat", reply: tasksReply };
    } catch (err) {
      console.error("Tasks reply failed:", err.message);
      return { type: "chat", reply: TASKS_TROUBLE_REPLY };
    }
  }

  if (looksDocsRelated(userMessage, history)) {
    if (!composio) {
      console.error("Docs request skipped: COMPOSIO_API_KEY is missing");
      return { type: "chat", reply: DOCS_TROUBLE_REPLY };
    }
    if (!composioUserId) {
      console.error("Docs request skipped: Telegram from.id is missing");
      return { type: "chat", reply: DOCS_TROUBLE_REPLY };
    }
    try {
      const docsReply = await getChatReplyWithDocs(
        userMessage,
        history,
        memories,
        conversationSummary,
        userName,
        trackingId,
        composioUserId,
      );
      if (
        docsReply &&
        typeof docsReply === "object" &&
        (docsReply.type === "docs_needs_connect" ||
          docsReply.type === "drive_needs_connect")
      ) {
        return docsReply;
      }
      return { type: "chat", reply: docsReply };
    } catch (err) {
      console.error("Docs reply failed:", err.message);
      return { type: "chat", reply: DOCS_TROUBLE_REPLY };
    }
  }

  if (looksGithubRelated(userMessage, history)) {
    if (!composio) {
      console.error("Github request skipped: COMPOSIO_API_KEY is missing");
      return { type: "chat", reply: GITHUB_TROUBLE_REPLY };
    }
    if (!composioUserId) {
      console.error("Github request skipped: Telegram from.id is missing");
      return { type: "chat", reply: GITHUB_TROUBLE_REPLY };
    }
    try {
      const githubReply = await getChatReplyWithGithub(
        userMessage,
        history,
        memories,
        conversationSummary,
        userName,
        trackingId,
        composioUserId,
      );
      if (
        githubReply &&
        typeof githubReply === "object" &&
        githubReply.type === "github_needs_connect"
      ) {
        return githubReply;
      }
      return { type: "chat", reply: githubReply };
    } catch (err) {
      console.error("Github reply failed:", err.message);
      return { type: "chat", reply: GITHUB_TROUBLE_REPLY };
    }
  }

  if (looksDriveRelated(userMessage, history)) {
    if (!composio) {
      console.error("Drive request skipped: COMPOSIO_API_KEY is missing");
      return { type: "chat", reply: DRIVE_TROUBLE_REPLY };
    }
    if (!composioUserId) {
      console.error("Drive request skipped: Telegram from.id is missing");
      return { type: "chat", reply: DRIVE_TROUBLE_REPLY };
    }
    try {
      const driveReply = await getChatReplyWithDrive(
        userMessage,
        history,
        memories,
        conversationSummary,
        userName,
        trackingId,
        composioUserId,
      );
      if (
        driveReply &&
        typeof driveReply === "object" &&
        driveReply.type === "gdrive_needs_connect"
      ) {
        return driveReply;
      }
      return { type: "chat", reply: driveReply };
    } catch (err) {
      console.error("Drive reply failed:", err.message);
      return { type: "chat", reply: DRIVE_TROUBLE_REPLY };
    }
  }

  if (looksCalendarRelated(userMessage, history)) {
    if (!composio) {
      console.error("Calendar request skipped: COMPOSIO_API_KEY is missing");
      return { type: "chat", reply: CALENDAR_TROUBLE_REPLY };
    }

    if (!composioUserId) {
      console.error("Calendar request skipped: Telegram from.id is missing");
      return { type: "chat", reply: CALENDAR_TROUBLE_REPLY };
    }

    try {
      const calendarReply = await getChatReplyWithCalendar(
        userMessage,
        history,
        memories,
        conversationSummary,
        userName,
        trackingId,
        composioUserId,
      );
      if (
        calendarReply &&
        typeof calendarReply === "object" &&
        calendarReply.type === "calendar_needs_connect"
      ) {
        return calendarReply;
      }
      return { type: "chat", reply: calendarReply };
    } catch (err) {
      console.error("Calendar reply failed:", err.message);
      return { type: "chat", reply: CALENDAR_TROUBLE_REPLY };
    }
  }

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
    decision.type === "reminder" ||
    decision.type === "reminder_cancel" ||
    decision.type === "reminder_update"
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
multi → {"type":"multi","actions":[...]} — user combines TWO OR MORE requests in one message. Each item in actions is a full search/chat/ask object (same shapes as above). Process in order.
search → {"type":"search","query":"..."} (live info only: weather, news, scores, prices)

Weather/live info WITHOUT a city or place → chat, ask which city naturally. Do NOT use search until you have a location.
Weather WITH a place → search, e.g. {"type":"search","query":"weather tomorrow Bangalore"}
If user already asked weather and you asked which city, their next message with just a place name is handled by the backend — you don't need to search-route that reply.

Location priority for "here" / "my city" / "my area" / vague location words in searches:
1. FIRST use the "current city (just confirmed in THIS conversation)" fact above, if present. Always use that exact city name in the search query.
2. If that fact is not present, use the most recent city the user mentioned in the RECENT conversation history (not the compressed summary, not stored memories).
3. If both are absent, chat-route and ask which city — never guess from stored memories.
Stored memories or the compressed summary about a city are ONLY a fallback when the current conversation says nothing about location. A city in stored memory that CONFLICTS with the current-city fact must be ignored.

There is NO separate reminder / scheduled-ping feature. If the user asks to be reminded or pinged later, that is a Google Tasks ask (tool routing handles it) — do NOT invent a confirmation that a reminder was set in chat-only mode, and do NOT claim you can't help; the tasks/calendar tool paths cover it.

Multi-intent examples:
- "what's the weather in Bangalore and also how's your day" → {"type":"multi","actions":[{"type":"search","query":"weather Bangalore"},{"type":"chat","reply":"..."}]}

Priority: multi > search > chat. Greetings = chat, not ask.

Low-effort acknowledgments (any short flat reply — k, ok, hmm, mm, yeah, yha, lol, 👍, etc.) → chat, NEVER ask. They're not asking you anything. Reply in 1–5 words when you can; one short sentence max. No follow-up questions unless the thread is clearly mid-conversation and stuck. No paragraphs, no recap, no "anything else?" — match their energy.

CRITICAL — routing format overrides the "reply with message text only" rule in personality:
- Your entire response must be ONE valid JSON object. No plain text outside JSON.
- Put elio's personality in the "reply" field for chat/ask only — never output {} or an empty object.
- Example chat: {"type":"chat","reply":"hey | what's up"}
- Example search: {"type":"search","query":"weather Bangalore today"}`;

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
      action === "remind" ||
      action === "reminder" ||
      action === "reminder_cancel" ||
      action === "reminder_update"
        ? "chat"
        : action === "ask_clarification"
          ? "ask"
          : action === "memory_save"
            ? "chat"
            : action;
    parsed = { ...parsed, type: mapped };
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
    const reply = chatReplyFromParsed(parsed);
    if (!reply || isBareJsonShell(reply)) return null;
    return { type: "chat", reply };
  }

  // Legacy reminder types from older prompts — drop so multi/chat can recover.
  if (
    parsed.type === "reminder" ||
    parsed.type === "reminder_cancel" ||
    parsed.type === "reminder_update"
  ) {
    return null;
  }

  if (parsed.type === "search" && parsed.query) {
    return { type: "search", query: String(parsed.query).trim() };
  }

  return null;
}

function normalizeDecision(raw) {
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
      action === "remind" ||
      action === "reminder" ||
      action === "reminder_cancel" ||
      action === "reminder_update"
        ? "chat"
        : action === "ask_clarification"
          ? "ask"
          : action === "memory_save"
            ? "chat"
            : action;
    parsed.type = mapped;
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
  // Connect/decision objects must not stringify to "[object Object]" and pass as usable.
  if (typeof reply !== "string") return false;
  const t = reply.trim();
  if (!t) return false;
  if (/^(null|\[null\]|undefined)$/i.test(t)) return false;

  // Drop truncated scraps ("ro", "th", "a") — real short replies are allowlisted.
  const bubbles = t
    .split("|")
    .map((b) => b.trim())
    .filter(Boolean);
  if (bubbles.length === 0) return false;
  if (bubbles.every((b) => b.length <= 3 && !isAllowedShortReply(b)))
    return false;
  if (
    bubbles.length === 1 &&
    bubbles[0].length <= 2 &&
    !isAllowedShortReply(bubbles[0])
  ) {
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

// DeepSeek V4 thinking mode requires reasoning_content to be echoed back on
// any assistant turn that made tool_calls — otherwise the next request 400s.
function assistantToolTurnMessage(response, toolCalls) {
  const msg = {
    role: "assistant",
    content: response.content || null,
    tool_calls: toolCalls,
  };
  if (response.reasoningContent) {
    msg.reasoning_content = response.reasoningContent;
  }
  return msg;
}

async function callLlm(
  messages,
  maxTokens = 150,
  temperature = 0.7,
  timeoutMs = TIMEOUT_MS,
  jsonMode = false,
  trackingId = null,
  tools = null,
  toolChoice = "auto",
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

  if (tools?.length) {
    payload.tools = tools;
    payload.tool_choice = toolChoice;
  }

  // Keep Telegram snappy: disable DeepSeek thinking unless explicitly enabled.
  // Tool loops still round-trip reasoning_content if the provider returns it.
  if (IS_DEEPSEEK) {
    const effort = (process.env.OPENROUTER_REASONING_EFFORT || "none").trim();
    payload.reasoning = { effort };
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

      const reasoningContent =
        message?.reasoning_content ||
        (typeof message?.reasoning === "string" ? message.reasoning : null) ||
        null;

      return {
        content: message?.content || "",
        reasoningContent,
        toolCalls: message?.tool_calls || [],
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
