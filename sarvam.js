import dotenv from "dotenv";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

dotenv.config();

// Read the brain prompt once when the server starts.
// If brain/brain.md is missing, this throws immediately and the server won't start.
const __dirname = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT = readFileSync(join(__dirname, "brain/brain.md"), "utf-8").trim();

const API_URL = process.env.SARVAM_API_URL || "https://api.sarvam.ai/v1/chat/completions";
const MODEL = "sarvam-30b";
const TIMEOUT_MS = 30000;

// Remove lines the LLM sometimes adds that shouldn't appear in replies.
// Joins multiple lines into bubbles separated by |.
function cleanReply(raw) {
  const lines = raw
    .trim()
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
  const apiKey = process.env.SARVAM_API_KEY;

  if (!apiKey) {
    throw new Error("SARVAM_API_KEY is missing in .env");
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

  const raw = await callSarvam(messages);
  const reply = cleanReply(raw);

  if (!reply) {
    throw new Error("Sarvam returned an empty reply");
  }

  return reply;
}

function parseJsonFromReply(raw) {
  const match = raw.trim().match(/\{[\s\S]*\}/);
  if (!match) return null;

  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

async function callSarvam(messages, maxTokens = 150, temperature = 0.7) {
  const apiKey = process.env.SARVAM_API_KEY;

  if (!apiKey) {
    throw new Error("SARVAM_API_KEY is missing in .env");
  }

  let response;

  try {
    response = await fetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "api-subscription-key": apiKey,
      },
      body: JSON.stringify({
        model: MODEL,
        messages,
        temperature,
        max_tokens: maxTokens,
        reasoning_effort: null,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    if (err.name === "TimeoutError") {
      throw new Error("Sarvam API timed out — try again");
    }
    throw new Error(`Sarvam API unreachable (${err.message})`);
  }

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Sarvam API error ${response.status}: ${error}`);
  }

  const data = await response.json();
  const message = data.choices?.[0]?.message;
  return message?.content || message?.reasoning_content || "";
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

function istToUtc(dateStr, timeStr) {
  return new Date(`${dateStr}T${timeStr}:00+05:30`);
}

export async function parseReminder(userMessage) {
  const nowUtc = new Date().toISOString();
  const istNow = getIstNow();

  const raw = await callSarvam(
    [
      {
        role: "system",
        content: `You decide if the user wants to create a reminder.

User timezone: India (IST).
Today's date in IST: ${istNow.date}
Current time in IST (24h): ${istNow.time}
Current UTC time: ${nowUtc}

Examples:
- "remind me at 10:58 to attend meeting" at 22:57 IST → {"title":"attend meeting","date":"${istNow.date}","time":"22:58"}
- "remind me to call mom tomorrow at 7 pm" → use tomorrow's date, time "19:00"
- "ping me in an hour" → add 1 hour to current IST time

If they want a reminder, reply with ONLY JSON like:
{"title":"attend meeting","date":"2026-06-29","time":"22:58"}

Rules:
- title = short task
- date = YYYY-MM-DD in IST
- time = HH:MM in 24-hour IST (10:58 pm = 22:58, not 10:58)
- If the time is only a few minutes ahead of now, use TODAY's date (${istNow.date}), not tomorrow
- If user says "10:58" in the evening, they mean 22:58

If this is normal chat and NOT a reminder request, reply with ONLY:
{"reminder":false}`,
      },
      { role: "user", content: userMessage },
    ],
    120,
    0.3
  );

  const parsed = parseJsonFromReply(raw);
  if (!parsed || parsed.reminder === false) return null;
  if (!parsed.title || !parsed.date || !parsed.time) return null;

  const date = String(parsed.date).trim();
  const time = String(parsed.time).trim().slice(0, 5);
  const remindAt = istToUtc(date, time);

  if (Number.isNaN(remindAt.getTime()) || remindAt <= new Date()) {
    return { invalid: true };
  }

  return {
    title: String(parsed.title).trim(),
    remind_at: remindAt.toISOString(),
  };
}
