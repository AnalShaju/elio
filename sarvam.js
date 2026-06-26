import dotenv from "dotenv";
import { getBrain } from "./brain/index.js";

dotenv.config();

const API_URL =
  process.env.SARVAM_API_URL || "https://api.sarvam.ai/v1/chat/completions";
const MODEL = "sarvam-30b";
const TIMEOUT_MS = 30000;

function cleanReply(raw) {
  const text = raw.trim();

  const lines = text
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

  if (!lines.length) return "";
  if (lines.length === 1) return lines[0];
  return lines.join(" | ");
}

export async function getChatReply(userMessage, history = []) {
  const apiKey = process.env.SARVAM_API_KEY;

  if (!apiKey) {
    throw new Error("SARVAM_API_KEY is missing in .env");
  }

  const messages = [
    { role: "system", content: getBrain() },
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
    throw new Error(
      `Sarvam API unreachable — check internet and SARVAM_API_URL (${err.message})`
    );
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
