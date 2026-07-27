// In-memory per-conversation hints that outrank long-term memory.
// Kept small on purpose: only facts the user has just confirmed in the
// current live conversation belong here (e.g. their city right now), so
// stale Mem0 memories can never override what they just said.
//
// Not persisted — cleared on process restart. Long-term storage stays
// in Supabase / Mem0.

const currentCityByChat = new Map();
// Pending Google Calendar ask waiting on OAuth — keyed by Telegram user id.
const pendingCalendarByUser = new Map();
// Pending Google Tasks ask waiting on OAuth — keyed by Telegram user id.
const pendingTasksByUser = new Map();
// Pending Google Contacts ask waiting on OAuth — keyed by Telegram user id.
const pendingContactsByUser = new Map();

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

export function setPendingCalendarIntent(userId, message) {
  const uid = String(userId || "").trim();
  const text = String(message || "").trim();
  if (!uid || !text) return;
  pendingCalendarByUser.set(uid, {
    message: text,
    savedAt: Date.now(),
  });
}

export function getPendingCalendarIntent(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const entry = pendingCalendarByUser.get(uid);
  if (!entry) return null;
  // Drop after 30 minutes so a stale dentist ask doesn't fire tomorrow.
  if (Date.now() - entry.savedAt > 30 * 60 * 1000) {
    pendingCalendarByUser.delete(uid);
    return null;
  }
  return entry.message;
}

export function clearPendingCalendarIntent(userId) {
  pendingCalendarByUser.delete(String(userId || ""));
}

export function setPendingTasksIntent(userId, message) {
  const uid = String(userId || "").trim();
  const text = String(message || "").trim();
  if (!uid || !text) return;
  pendingTasksByUser.set(uid, {
    message: text,
    savedAt: Date.now(),
  });
}

export function getPendingTasksIntent(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const entry = pendingTasksByUser.get(uid);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > 30 * 60 * 1000) {
    pendingTasksByUser.delete(uid);
    return null;
  }
  return entry.message;
}

export function clearPendingTasksIntent(userId) {
  pendingTasksByUser.delete(String(userId || ""));
}

export function setPendingContactsIntent(userId, message) {
  const uid = String(userId || "").trim();
  const text = String(message || "").trim();
  if (!uid || !text) return;
  pendingContactsByUser.set(uid, {
    message: text,
    savedAt: Date.now(),
  });
}

export function getPendingContactsIntent(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const entry = pendingContactsByUser.get(uid);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > 30 * 60 * 1000) {
    pendingContactsByUser.delete(uid);
    return null;
  }
  return entry.message;
}

export function clearPendingContactsIntent(userId) {
  pendingContactsByUser.delete(String(userId || ""));
}
