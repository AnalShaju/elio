// In-memory per-conversation hints that outrank long-term memory.
// Kept small on purpose: only facts the user has just confirmed in the
// current live conversation belong here (e.g. their city right now), so
// stale Mem0 memories can never override what they just said.
//
// Not persisted — cleared on process restart. Long-term storage stays
// in Supabase / Mem0.

const currentCityByChat = new Map();

export function setCurrentCity(chatId, city) {
  const trimmed = String(city || "").trim();
  if (!trimmed) return;
  currentCityByChat.set(String(chatId), trimmed);
}

export function getCurrentCity(chatId) {
  return currentCityByChat.get(String(chatId)) || null;
}

export function clearCurrentCity(chatId) {
  currentCityByChat.delete(String(chatId));
}
