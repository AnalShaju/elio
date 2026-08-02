import dotenv from "dotenv";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { SUMMARY_MAX_WORDS } from "../core/constants.js";
import { track } from "./posthog.js";
import { getCurrentCity } from "../core/session.js";
import { getLLMProvider } from "../llm/index.js";
import {
  buildContext,
  buildSystemPrompt,
  resolveTimezone as resolveContextTimezone,
} from "../core/contextBuilder.js";
import { runPlanner } from "../core/planner.js";

dotenv.config();

// brain/brain.md is the single source of truth for Elio's personality.
// Routing and getChatReply both load it via SYSTEM_PROMPT at startup.
const __dirname = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT = readFileSync(
  join(__dirname, "../../brain/brain.md"),
  "utf-8",
).trim();

/** Active LLM backend — OpenRouter today; never call the vendor from call sites. */
const llmProvider = getLLMProvider();
const TIMEOUT_MS = llmProvider.defaultTimeoutMs;

const PLAIN_TEXT_SUFFIX = `

CRITICAL OUTPUT FORMAT — HARD RULE:
Output ONLY the plain message text the user should read on Telegram. Never JSON. Never a code fence. Never keys like "type", "action", "reply". Never wrap in braces { }. If your first character would be "{", stop and start over with the actual message. Never use markdown: no **bold**, no *italics*, no # headers, no backticks, no bullet lists. Section labels must be plain words without ** around them. Use "|" only to split bubbles when the parts say different things — never send two bubbles that repeat the same confirmation. Nothing else about the reply's structure — just the words.`;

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
  const joined =
    lines.length === 1
      ? normalizeBubbleSeparators(lines[0])
      : normalizeBubbleSeparators(lines.join(" | "));
  // Telegram replies are plain text — strip leftover markdown bold markers.
  return joined.replace(/\*\*/g, "");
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
  return resolveContextTimezone(chatId);
}

/** ContextBuilder owns prompt context — thin bridge for remaining llm.js call sites. */
function appendContextToSystem(systemContent, fields = {}) {
  return buildSystemPrompt(systemContent, fields);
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

  const prompt = `Update the running conversation summary for a personal Telegram assistant.

Merge the existing summary with the new messages. Keep only durable context:
- ongoing topics and plans
- unfinished asks / open loops
- decisions and preferences stated
- important people, places, dates, tools used

Do NOT list every message. Drop small talk and one-off chatter.
Write plain prose (no bullets). Target ~300–450 words max; shorter is fine if little happened.
If the existing summary is empty, create a fresh concise summary from the new messages only.

Existing summary:
${existingSummary?.trim() || "(none)"}

New messages to fold in:
${lines}`;

  const raw = await callLlm(
    [{ role: "user", content: prompt }],
    700,
    0.2,
    TIMEOUT_MS,
    false,
    trackingId,
  );

  let summary = cleanReply(raw.content);
  if (!summary) return existingSummary?.trim() || null;

  // Soft trim if the model overshoots the word budget.
  const words = summary.split(/\s+/).filter(Boolean);
  if (words.length > SUMMARY_MAX_WORDS) {
    summary = words.slice(0, SUMMARY_MAX_WORDS).join(" ");
  }
  return summary;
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



async function plannerDomainReply(
  userMessage,
  history,
  memories,
  conversationSummary,
  userName,
  trackingId,
  composioUserId,
) {
  const context = await buildContext({
    chatId: trackingId,
    query: userMessage,
    userName,
    composioUserId,
    includeIntegrations: true,
  });
  context.memories = memories;
  context.userName = userName;
  context.conversationSummary = conversationSummary;
  const result = await runPlanner({
    context,
    userMessage,
    history,
    composioUserId,
    trackingId,
  });
  if (result.needsConnect) return result.needsConnect;
  return result.reply;
}

export async function getChatReplyWithCalendar(
  userMessage,
  history = [],
  memories = [],
  conversationSummary = null,
  userName = null,
  trackingId = null,
  composioUserId = null,
) {
  return plannerDomainReply(
    userMessage, history, memories, conversationSummary, userName, trackingId, composioUserId,
  );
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
  return plannerDomainReply(
    userMessage, history, memories, conversationSummary, userName, trackingId, composioUserId,
  );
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
  return plannerDomainReply(
    userMessage, history, memories, conversationSummary, userName, trackingId, composioUserId,
  );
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
  return plannerDomainReply(
    userMessage, history, memories, conversationSummary, userName, trackingId, composioUserId,
  );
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
  return plannerDomainReply(
    userMessage, history, memories, conversationSummary, userName, trackingId, composioUserId,
  );
}

export async function getChatReplyWithGmail(
  userMessage,
  history = [],
  memories = [],
  conversationSummary = null,
  userName = null,
  trackingId = null,
  composioUserId = null,
) {
  return plannerDomainReply(
    userMessage, history, memories, conversationSummary, userName, trackingId, composioUserId,
  );
}

export {
  looksCalendarRelated,
  looksTasksRelated,
  looksDocsRelated,
  looksDriveRelated,
  looksGithubRelated,
  looksGmailRelated,
} from "../core/intentHints.js";

/** @deprecated Removed — use lib/planner.js runPlanner */
export async function decideMessage() {
  throw new Error("decideMessage removed — use lib/planner.js runPlanner");
}


function describeEvent(event) {
  switch (event.type) {
    case "name_unknown":
      return "The user asked what their name is and you genuinely don't know yet. Ask naturally, the way a friend would when meeting someone — curious and warm. Never say 'I don't have that information' or anything robotic.";
    case "name_known":
      return `The user asked what their name is. Their name is ${event.name}. Tell them naturally.`;
    case "welcome_new":
      return `A new user just sent /start.${event.name ? ` You might call them ${event.name}.` : ""} Introduce yourself as Elio, their personal AI companion in Telegram. Mention briefly they can text or send voice notes. Warm and short.`;
    case "welcome_return":
      return `A returning user sent /start.${event.name ? ` Their name is ${event.name}.` : ""} Welcome them back naturally.`;
    case "voice_unsupported":
      // Legacy event — voice notes are supported via Whisper; should not be used.
      return "Voice notes work for this user. Confirm you can understand voice notes and they can send another anytime. Reply in text. Never say voice is unsupported or coming soon.";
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

/**
 * Thin adapter over LLMProvider.chat — same signature as before so all
 * call sites in this file stay unchanged. No vendor URLs/keys here.
 */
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
  const result = await llmProvider.chat({
    messages,
    maxTokens,
    temperature,
    timeoutMs,
    jsonMode,
    tools,
    toolChoice,
  });

  if (trackingId && result.usage) {
    const cacheRead = result.usage.cacheReadTokens ?? 0;
    track("llm_call", trackingId, {
      cached: cacheRead > 0,
      cache_read_tokens: cacheRead,
      cache_write_tokens: result.usage.cacheWriteTokens ?? 0,
      prompt_tokens: result.usage.promptTokens ?? null,
      completion_tokens: result.usage.completionTokens ?? null,
    });
  }

  return {
    content: result.content || "",
    reasoningContent: result.reasoningContent ?? null,
    toolCalls: result.toolCalls || [],
    finishReason: result.finishReason ?? null,
  };
}
