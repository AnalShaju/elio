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
// Pending Google Docs ask waiting on OAuth — keyed by Telegram user id.
const pendingDocsByUser = new Map();
// Pending GitHub ask waiting on OAuth — keyed by Telegram user id.
const pendingGithubByUser = new Map();
// Pending Google Drive ask waiting on OAuth — keyed by Telegram user id.
const pendingDriveByUser = new Map();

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

export function setPendingDocsIntent(userId, message) {
  const uid = String(userId || "").trim();
  const text = String(message || "").trim();
  if (!uid || !text) return;
  pendingDocsByUser.set(uid, {
    message: text,
    savedAt: Date.now(),
  });
}

export function getPendingDocsIntent(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const entry = pendingDocsByUser.get(uid);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > 30 * 60 * 1000) {
    pendingDocsByUser.delete(uid);
    return null;
  }
  return entry.message;
}

export function clearPendingDocsIntent(userId) {
  pendingDocsByUser.delete(String(userId || ""));
}

export function setPendingGithubIntent(userId, message) {
  const uid = String(userId || "").trim();
  const text = String(message || "").trim();
  if (!uid || !text) return;
  pendingGithubByUser.set(uid, {
    message: text,
    savedAt: Date.now(),
  });
}

export function getPendingGithubIntent(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const entry = pendingGithubByUser.get(uid);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > 30 * 60 * 1000) {
    pendingGithubByUser.delete(uid);
    return null;
  }
  return entry.message;
}

export function clearPendingGithubIntent(userId) {
  pendingGithubByUser.delete(String(userId || ""));
}

export function setPendingDriveIntent(userId, message) {
  const uid = String(userId || "").trim();
  const text = String(message || "").trim();
  if (!uid || !text) return;
  pendingDriveByUser.set(uid, {
    message: text,
    savedAt: Date.now(),
  });
}

export function getPendingDriveIntent(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const entry = pendingDriveByUser.get(uid);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > 30 * 60 * 1000) {
    pendingDriveByUser.delete(uid);
    return null;
  }
  return entry.message;
}

export function clearPendingDriveIntent(userId) {
  pendingDriveByUser.delete(String(userId || ""));
}
