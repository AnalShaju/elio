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
        temperature: 0.7,
        max_tokens: 150,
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
  const raw = message?.content || message?.reasoning_content || "";
  const reply = cleanReply(raw);

  if (!reply) {
    throw new Error("Sarvam returned an empty reply");
  }

  return reply;
}
