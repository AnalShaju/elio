/**
 * Voice → text via Groq Whisper.
 * Used only as a front-door adapter; product flow stays handleTextTurn.
 */

import dotenv from "dotenv";

dotenv.config();

const GROQ_TRANSCRIPTIONS_URL =
  "https://api.groq.com/openai/v1/audio/transcriptions";
/** Default Groq Whisper model — override with GROQ_WHISPER_MODEL in .env */
const DEFAULT_MODEL = "whisper-large-v3-turbo";
const MAX_BYTES = 25 * 1024 * 1024;

function getApiKey() {
  return process.env.GROQ_API_KEY?.trim() || null;
}

/** Resolved Whisper model id used for STT. */
export function getWhisperModel() {
  return process.env.GROQ_WHISPER_MODEL?.trim() || DEFAULT_MODEL;
}

/**
 * Resolve Whisper language for multilingual users.
 * Priority:
 * 1) GROQ_WHISPER_LANGUAGE env (force one language, or "auto")
 * 2) Telegram user's language_code (per-user, e.g. en / hi / ml / es)
 * 3) null = Whisper auto-detect
 *
 * @param {{ telegramLanguageCode?: string|null }} [opts]
 * @returns {string|null} ISO-639-1 code or null for auto
 */
export function resolveWhisperLanguage({ telegramLanguageCode = null } = {}) {
  const env = (process.env.GROQ_WHISPER_LANGUAGE || "").trim().toLowerCase();
  if (env === "auto" || env === "detect") return null;
  if (env && /^[a-z]{2}(?:-[a-z]+)?$/i.test(env)) {
    return env.split("-")[0];
  }

  const tg = String(telegramLanguageCode || "")
    .trim()
    .toLowerCase()
    .split(/[-_]/)[0];
  if (tg && /^[a-z]{2}$/.test(tg)) return tg;

  return null;
}

/** @deprecated use resolveWhisperLanguage — kept for callers/tests */
export function getWhisperLanguage() {
  return resolveWhisperLanguage();
}

export function isVoiceTranscriptionConfigured() {
  return Boolean(getApiKey());
}

/**
 * Download a Telegram file (voice/audio) into a Buffer.
 * @param {import("telegraf").Telegram} telegram
 * @param {string} fileId
 */
export async function downloadTelegramFile(telegram, fileId) {
  if (!telegram || !fileId) {
    throw new Error("telegram file download requires telegram client and fileId");
  }

  const link = await telegram.getFileLink(fileId);
  const url = typeof link === "string" ? link : link?.href;
  if (!url) {
    throw new Error("telegram getFileLink returned no url");
  }

  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) {
    throw new Error(`telegram file download failed: ${res.status}`);
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer.length) {
    throw new Error("telegram file download returned empty audio");
  }
  if (buffer.length > MAX_BYTES) {
    throw new Error("audio file too large for transcription");
  }
  return buffer;
}

/**
 * Transcribe audio bytes with Groq Whisper.
 * @param {Buffer|Uint8Array} buffer
 * @param {{ filename?: string, mimeType?: string, language?: string|null }} [opts]
 * @returns {Promise<string>}
 */
export async function transcribeAudioBuffer(
  buffer,
  { filename = "voice.ogg", mimeType = "audio/ogg", language } = {},
) {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error("GROQ_API_KEY is missing in .env");
  }
  if (!buffer?.length) {
    throw new Error("empty audio buffer");
  }

  const lang =
    language === undefined ? resolveWhisperLanguage() : language || null;

  const bytes =
    buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const form = new FormData();
  form.append(
    "file",
    new Blob([bytes], { type: mimeType || "application/octet-stream" }),
    filename || "voice.ogg",
  );
  form.append("model", getWhisperModel());
  form.append("response_format", "json");
  form.append("temperature", "0");
  // Neutral prompt — do not force English; users speak many languages.
  form.append(
    "prompt",
    "Casual personal assistant chat. Transcribe in the spoken language.",
  );
  if (lang) form.append("language", String(lang));

  const res = await fetch(GROQ_TRANSCRIPTIONS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: form,
    signal: AbortSignal.timeout(
      Number(process.env.GROQ_TRANSCRIBE_TIMEOUT_MS) || 45000,
    ),
  });

  const raw = await res.text();
  let body = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    body = null;
  }

  if (!res.ok) {
    const msg =
      body?.error?.message ||
      body?.message ||
      raw?.slice(0, 200) ||
      `groq transcription failed: ${res.status}`;
    throw new Error(msg);
  }

  const text = String(body?.text || "").trim();
  if (!text) {
    throw new Error("groq transcription returned empty text");
  }
  return text;
}
