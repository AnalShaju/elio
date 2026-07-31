import { retrieveMemory, saveConversation } from "../services/memory.js";
import { getCurrentCity } from "./session.js";

const RETRIEVE_TIMEOUT_MS = 1200;

/** Recent save fingerprints per chat — in-process only, no DB. */
const recentSaveByChat = new Map();
const RECENT_SAVE_TTL_MS = 15 * 60 * 1000;
const RECENT_SAVE_MAX = 24;

/**
 * MemoryManager is the sole owner of retrieve/save/filter.
 * MEMORY_MANAGER_QUALITY=true enables extra dedupe/relevance/store gates.
 * Default: standard Mem0 retrieve + name/city filters + always save (legacy-safe).
 */
export function isMemoryManagerEnabled() {
  // Always "on" as the sole memory API — quality gates use a separate flag.
  return true;
}

export function isMemoryQualityEnabled() {
  const v = String(
    process.env.MEMORY_MANAGER_QUALITY || process.env.MEMORY_MANAGER || "",
  )
    .trim()
    .toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

// --- filters (same semantics as index.js / contextBuilder) ---

export function filterNameMemories(memories, userName) {
  if (!userName) return memories;
  return (memories || []).filter((item) => {
    const s = String(item).toLowerCase();
    return !/\b(user(?:'s)? name|their name is|name is|called them)\b/.test(s);
  });
}

export function filterCityMemories(memories, currentCity) {
  if (!currentCity) return memories || [];
  const cityLower = currentCity.toLowerCase();
  const locationPhrase =
    /\b(lives?\s+in|from|based\s+in|located\s+in|resides?\s+in|city\s+is|hometown|home\s+is)\b/;
  return (memories || []).filter((item) => {
    const s = String(item).toLowerCase();
    if (!locationPhrase.test(s)) return true;
    return s.includes(cityLower);
  });
}

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3);
}

function normalizeFingerprint(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function dedupeMemories(memories) {
  const seen = new Set();
  const out = [];
  for (const item of memories || []) {
    const key = normalizeFingerprint(item);
    if (!key || seen.has(key)) continue;
    // Near-duplicate: one string contains the other and lengths are close.
    let near = false;
    for (const prev of seen) {
      if (
        (key.includes(prev) || prev.includes(key)) &&
        Math.abs(key.length - prev.length) <= 24
      ) {
        near = true;
        break;
      }
    }
    if (near) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Soft relevance trim — Mem0 already ranks; we only drop clear zero-overlap
 * noise when the query has enough signal. Never returns empty if Mem0 had hits
 * (keeps at least the top 2) so UX doesn't go blank.
 */
function filterRelevantToQuery(memories, query) {
  const list = memories || [];
  if (list.length <= 1) return list;

  const qTokens = new Set(tokenize(query));
  if (qTokens.size < 2) return list;

  const scored = list.map((memory, index) => {
    const mTokens = tokenize(memory);
    let overlap = 0;
    for (const t of mTokens) {
      if (qTokens.has(t)) overlap += 1;
    }
    return { memory, overlap, index };
  });

  const relevant = scored.filter((s) => s.overlap > 0);
  if (relevant.length === 0) {
    return list.slice(0, 2);
  }

  relevant.sort((a, b) => b.overlap - a.overlap || a.index - b.index);
  return relevant.map((s) => s.memory);
}

const LOW_EFFORT_ACK =
  /^(ok|k|kk|okay|lol|lmao|haha|hehe|hmm|hm|mm|mhm|yeah|yep|yup|yah|ya|nah|nope|cool|nice|great|thanks|thank you|ty|thx|np|dw|sure|true|fair|same|wow|oh|bet|fr|tbh|ngl|rip|damn|oof|wait|what|hey|hi|yo|sup|👍|🙏|😂|😭)+[.!?]*$/i;

function hasDurableSignal(text) {
  const t = String(text || "").toLowerCase();
  return (
    /\b(my name|i(?:'m| am)|i live|i work|i study|favorite|favourite|prefer|allergic|birthday|from|girlfriend|boyfriend|wife|husband|job|school|college|uni|university|hate|love)\b/.test(
      t,
    ) ||
    /\b(?:call me|i go by)\b/.test(t) ||
    t.length >= 80
  );
}

/**
 * Decide whether this turn is worth sending to Mem0.
 * Conservative: only skip clear low-value noise.
 */
export function shouldStoreConversation(userMessage, assistantReply) {
  const u = String(userMessage || "").trim();
  const a = String(assistantReply || "").trim();

  if (!u || !a) return false;

  // Never store glitch / connect-CTA turns — no durable user facts.
  if (/something glitched on my end/i.test(a)) return false;
  if (/tap Connect below/i.test(a) || /aren't linked yet — tap Connect/i.test(a)) {
    return false;
  }

  if (LOW_EFFORT_ACK.test(u) && !hasDurableSignal(u)) return false;

  // Ultra-short pings with no personal signal.
  if (u.length < 6 && !hasDurableSignal(u)) return false;

  // Pure emoji / sticker-like
  if (/^[\p{Emoji}\s]+$/u.test(u) && !hasDurableSignal(u)) return false;

  return true;
}

function pruneRecentSaves(chatId, now = Date.now()) {
  const list = recentSaveByChat.get(String(chatId));
  if (!list) return [];
  const kept = list.filter((e) => now - e.at < RECENT_SAVE_TTL_MS);
  if (kept.length === 0) {
    recentSaveByChat.delete(String(chatId));
    return [];
  }
  recentSaveByChat.set(String(chatId), kept);
  return kept;
}

function isDuplicateRecentSave(chatId, userMessage) {
  const fp = normalizeFingerprint(userMessage);
  if (!fp || fp.length < 8) return false;
  const recent = pruneRecentSaves(chatId);
  return recent.some(
    (e) => e.fp === fp || (fp.length > 16 && (e.fp.includes(fp) || fp.includes(e.fp))),
  );
}

function rememberRecentSave(chatId, userMessage) {
  const fp = normalizeFingerprint(userMessage);
  if (!fp) return;
  const id = String(chatId);
  const list = pruneRecentSaves(id);
  list.push({ fp, at: Date.now() });
  while (list.length > RECENT_SAVE_MAX) list.shift();
  recentSaveByChat.set(id, list);
}

/**
 * Retrieve memories for a turn. Always uses Mem0 + 1200ms race + name/city
 * filters (current behavior). When MEMORY_MANAGER is on: dedupe + soft relevance.
 */
export async function retrieveRelevantMemories(
  chatId,
  query,
  { userName = null, currentCity = null, timeoutMs = RETRIEVE_TIMEOUT_MS } = {},
) {
  const city =
    currentCity !== null && currentCity !== undefined
      ? currentCity
      : getCurrentCity(chatId);

  let raw = [];
  try {
    raw = await Promise.race([
      retrieveMemory(chatId, query || ""),
      new Promise((resolve) => setTimeout(() => resolve([]), timeoutMs)),
    ]);
  } catch (err) {
    console.error("MemoryManager retrieve error:", err.message);
    raw = [];
  }

  let memories = filterCityMemories(filterNameMemories(raw, userName), city);

  if (isMemoryQualityEnabled()) {
    memories = dedupeMemories(memories);
    memories = filterRelevantToQuery(memories, query);
  }
  return memories;
}

/**
 * Sole store entrypoint for conversation memory.
 * With MEMORY_MANAGER_QUALITY: skip low-value + recent duplicates.
 */
export async function maybeSaveConversation(
  chatId,
  userMessage,
  assistantReply,
) {
  if (isMemoryQualityEnabled()) {
    if (!shouldStoreConversation(userMessage, assistantReply)) {
      console.log("MemoryManager: skip low-value turn");
      return null;
    }
    if (isDuplicateRecentSave(chatId, userMessage)) {
      console.log("MemoryManager: skip duplicate recent save");
      return null;
    }
  }

  const result = await saveConversation(chatId, userMessage, assistantReply);
  if (result && isMemoryQualityEnabled()) {
    rememberRecentSave(chatId, userMessage);
  }
  return result;
}

/** Alias — MemoryManager owns retrieve. */
export const retrieve = retrieveRelevantMemories;
/** Alias — MemoryManager owns save. */
export const save = maybeSaveConversation;
