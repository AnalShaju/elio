import dotenv from "dotenv";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

dotenv.config();

// Read the brain prompt once when the server starts.
// If brain/brain.md is missing, this throws immediately and the server won't start.
const __dirname = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT = readFileSync(
  join(__dirname, "brain/brain.md"),
  "utf-8",
).trim();

const API_URL = "https://openrouter.ai/api/v1/chat/completions";
// Primary model + fallbacks. OpenRouter tries them in order if one fails.
// To switch to Claude/paid model later, change MODEL to that slug.
const MODEL = "openai/gpt-oss-120b:free";
const FALLBACK_MODELS = [
  "nvidia/nemotron-nano-9b-v2:free",
  "meta-llama/llama-3.3-70b-instruct:free",
];
const TIMEOUT_MS = 30000;

// Remove lines the LLM sometimes adds that shouldn't appear in replies.
// Joins multiple lines into bubbles separated by |.
function cleanReply(raw) {
  const stripped = String(raw || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");

  // If the reply is a routing JSON or REMINDER line that leaked through, drop it.
  if (/^\{[\s\S]*"type"\s*:\s*"(chat|ask|reminder|todo|search)"[\s\S]*\}$/i.test(stripped)) {
    return "";
  }
  if (/^REMINDER:\s*.+\s*\|\s*.+$/i.test(stripped)) {
    return "";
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
  if (lines.length === 1) return lines[0];
  return lines.join(" | ");
}

export async function getChatReply(userMessage, history = [], memories = []) {
  const apiKey = process.env.OPENROUTER_API_KEY;

  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is missing in .env");
  }

  let systemContent = SYSTEM_PROMPT;

  if (memories.length > 0) {
    const memoryList = memories.map((item) => `- ${item}`).join("\n");
    systemContent += `\n\nThings you remember about this user:\n${memoryList}`;
  }

  const messages = [
    { role: "system", content: systemContent },
    ...history,
    { role: "user", content: userMessage },
  ];

  const raw = await callLlm(messages);
  const reply = cleanReply(raw);

  if (!reply) {
    throw new Error("LLM returned an empty reply");
  }

  return reply;
}

export async function decideMessage(userMessage, history = [], memories = []) {
  const apiKey = process.env.OPENROUTER_API_KEY;

  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is missing in .env");
  }

  const istNow = getIstNow();
  const nowUtc = new Date().toISOString();

  let systemContent = `${SYSTEM_PROMPT}\n\n${buildRoutingInstructions(istNow, nowUtc)}`;

  if (memories.length > 0) {
    const memoryList = memories.map((item) => `- ${item}`).join("\n");
    systemContent += `\n\nThings you remember about this user:\n${memoryList}`;
  }

  const messages = [
    { role: "system", content: systemContent },
    ...history,
    { role: "user", content: userMessage },
  ];

  let raw = await callLlm(messages, 300, 0.4, TIMEOUT_MS, true);
  let decision = normalizeDecision(raw);

  // Retry once if the model returned something we couldn't route.
  if (isSoftFallback(decision)) {
    const retryMessages = [
      { role: "system", content: `${systemContent}\n\nREMINDER: Reply with ONE JSON object and nothing else. No markdown, no tables, no prose.` },
      ...history,
      { role: "user", content: userMessage },
    ];
    raw = await callLlm(retryMessages, 300, 0.2, TIMEOUT_MS, true);
    decision = normalizeDecision(raw);
  }

  return decision;
}

function isSoftFallback(decision) {
  return (
    decision.type === "chat" &&
    typeof decision.reply === "string" &&
    /^sorry, i didn't quite catch that/i.test(decision.reply)
  );
}

function buildRoutingInstructions(istNow, nowUtc) {
  return `Analyze the user message. Reply with ONLY one JSON object. No prose, no code fences, no explanation.

User timezone: India (IST).
Today in IST: ${istNow.date}
Current time in IST (24h): ${istNow.time}
Current UTC time: ${nowUtc}

Types:

1) Normal chat — greetings, opinions, general conversation, questions about the bot:
{"type":"chat","reply":"your reply in Elio's style (use | between bubble lines if needed)"}

2) Follow-up question when genuinely unsure:
{"type":"ask","reply":"your question"}

3) Reminder — the user wants to be reminded later.
Trigger phrases include: "remind me", "ping me", "don't forget", "make sure I", or similar.

Extract ONLY two things:
- task = what they want to be reminded about (plain words, no fluff)
- time_phrase = the time-related words EXACTLY as the user wrote them

Rules:
- Do NOT calculate or convert the date/time yourself
- Do NOT guess whether a bare number means AM or PM
- Copy the time words as-is — another part of the system handles the exact time

Output as JSON (same meaning as REMINDER: [task] | [time_phrase]):
{"type":"reminder","title":"call mom","time_phrase":"at 10 tomorrow"}

Examples:
- "remind me at 10 tomorrow to call mom" → title "call mom", time_phrase "at 10 tomorrow"
- "don't forget I have to submit my assignment friday night" → title "submit my assignment", time_phrase "friday night"
- "ping me in 20 minutes to check the oven" → title "check the oven", time_phrase "in 20 minutes"

If the message is NOT a reminder request, do not use type reminder.

4) Todo — task list actions. ALWAYS include the "action" field.
LIST active: {"type":"todo","action":"list","filter":"active"}
LIST completed: {"type":"todo","action":"list","filter":"completed"}
LIST all: {"type":"todo","action":"list","filter":"all"}
CREATE: {"type":"todo","action":"create","title":"Buy milk","due_date":null}
COMPLETE (mark done, keep in db): {"type":"todo","action":"complete","match":"buy milk"}
DELETE (remove forever): {"type":"todo","action":"delete","match":"buy milk"}
EDIT: {"type":"todo","action":"edit","match":"buy milk","title":"buy bread"}
Unsure which todo: {"type":"ask","reply":"which task did you finish?"}
"show my todos"/"what are my tasks" → list active. "add X to my todo" → create.
title = the task itself only ("Add mili to my todo" → title "mili"). "remove from active list" = complete, NOT delete.

5) Web search — needs live/current info (weather, news today, stock/sports scores, recent events):
{"type":"search","query":"short clear search query"}

Priority when overlapping: reminder > todo > search > chat.
NEVER use "ask" for greetings or clear messages.
Search is NOT needed for: greetings, opinions, personal chat, reminders, todos, static general knowledge.

Output ONE JSON object only. Nothing before or after it.`;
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

  const parsed = parseJsonFromReply(raw);

  if (!parsed?.type) {
    const reply = cleanReply(raw);
    if (reply) return { type: "chat", reply };
    return { type: "chat", reply: "sorry, i didn't quite catch that — mind rephrasing?" };
  }

  if (parsed.type === "ask" && parsed.reply) {
    return { type: "ask", reply: String(parsed.reply).trim() };
  }

  if (parsed.type === "chat" && parsed.reply) {
    const reminderInReply = String(parsed.reply).match(
      /REMINDER:\s*(.+?)\s*\|\s*(.+)/i,
    );
    if (reminderInReply) {
      return {
        type: "reminder",
        title: reminderInReply[1].trim(),
        time_phrase: reminderInReply[2].trim(),
      };
    }

    const reply = cleanReply(String(parsed.reply));
    if (!reply) return { type: "chat", reply: "hey!" };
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

  if (parsed.type === "todo") {
    const intent = buildTodoIntent(parsed);
    if (!intent) {
      return { type: "ask", reply: "what would you like me to do with your todos?" };
    }
    if (intent.ask) return { type: "ask", reply: intent.ask };
    return { type: "todo", intent };
  }

  if (parsed.type === "search" && parsed.query) {
    return { type: "search", query: String(parsed.query).trim() };
  }

  return { type: "chat", reply: "sorry, i didn't quite catch that — mind rephrasing?" };
}

function buildTodoIntent(parsed) {
  const action = parsed.action || "create";

  if (action === "list") {
    const filter = parsed.filter || "active";
    if (!["active", "completed", "all"].includes(filter)) {
      return { action: "list", filter: "active" };
    }
    return { action: "list", filter };
  }

  if (action === "complete" || action === "delete" || action === "edit") {
    const match = String(parsed.match || "").trim();
    if (!match) {
      return {
        ask:
          action === "complete"
            ? "which task did you finish?"
            : action === "delete"
              ? "which task should I delete?"
              : "which task should I update?",
      };
    }

    const result = { action, match };

    if (action === "edit") {
      result.title = String(parsed.title || "").trim();
      if (!result.title) return null;
    }

    return result;
  }

  if (!parsed.title) return null;

  const dueDate = parsed.due_date;
  const dueAt =
    dueDate && dueDate !== "null" ? String(dueDate).trim().slice(0, 10) : null;

  return {
    action: "create",
    title: String(parsed.title).trim(),
    due_at: dueAt,
  };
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

  systemContent += `\n\nWeb search results (use these to answer accurately):\n${searchResults}\n\nAnswer using the search results above. Stay in Elio's friendly style.`;

  const messages = [
    { role: "system", content: systemContent },
    ...history,
    { role: "user", content: userMessage },
  ];

  const raw = await callLlm(messages, 200);
  const reply = cleanReply(raw);

  if (!reply) {
    throw new Error("LLM returned an empty reply");
  }

  return reply;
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
) {
  const apiKey = process.env.OPENROUTER_API_KEY;

  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is missing in .env");
  }

  const payload = {
    model: MODEL,
    models: [MODEL, ...FALLBACK_MODELS],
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

function getIstNow() {
  const date = new Date().toLocaleDateString("en-CA", {
    timeZone: "Asia/Kolkata",
  });
  const time = new Date().toLocaleTimeString("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  return { date, time };
}
