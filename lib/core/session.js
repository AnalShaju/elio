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
// Pending Gmail ask waiting on OAuth — keyed by Telegram user id.
const pendingGmailByUser = new Map();
// Last GitHub repo/run touched in this process — keyed by Telegram user id.
const githubContextByUser = new Map();
// Last Gmail message/thread touched in this process — keyed by Telegram user id.
const gmailContextByUser = new Map();
// Mutating action awaiting Yes / Edit / Cancel — keyed by Telegram user id.
const pendingActionByUser = new Map();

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

/**
 * Remember the last GitHub owner/repo/run the user touched so follow-ups
 * like "rerun it" / "why did ci fail" work without repeating owner/repo.
 */
export function rememberGithubContext(userId, patch = {}) {
  const uid = String(userId || "").trim();
  if (!uid) return;
  const prev = githubContextByUser.get(uid) || {};
  const next = {
    owner:
      patch.owner != null && String(patch.owner).trim()
        ? String(patch.owner).trim()
        : prev.owner || null,
    repo:
      patch.repo != null && String(patch.repo).trim()
        ? String(patch.repo).trim()
        : prev.repo || null,
    runId:
      patch.runId != null && String(patch.runId).trim() !== ""
        ? patch.runId
        : prev.runId ?? null,
    savedAt: Date.now(),
  };
  if (!next.owner && !next.repo && next.runId == null) return;
  githubContextByUser.set(uid, next);
}

export function getGithubContext(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const entry = githubContextByUser.get(uid);
  if (!entry) return null;
  // Drop after 12 hours so stale run ids don't linger forever.
  if (Date.now() - entry.savedAt > 12 * 60 * 60 * 1000) {
    githubContextByUser.delete(uid);
    return null;
  }
  return {
    owner: entry.owner || null,
    repo: entry.repo || null,
    runId: entry.runId ?? null,
  };
}

export function clearGithubContext(userId) {
  githubContextByUser.delete(String(userId || ""));
}

export function setPendingGmailIntent(userId, message) {
  const uid = String(userId || "").trim();
  const text = String(message || "").trim();
  if (!uid || !text) return;
  pendingGmailByUser.set(uid, {
    message: text,
    savedAt: Date.now(),
  });
}

export function getPendingGmailIntent(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const entry = pendingGmailByUser.get(uid);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > 30 * 60 * 1000) {
    pendingGmailByUser.delete(uid);
    return null;
  }
  return entry.message;
}

export function clearPendingGmailIntent(userId) {
  pendingGmailByUser.delete(String(userId || ""));
}

/**
 * Remember the last Gmail message/thread so follow-ups like
 * "reply to that" / "forward this" work without repeating ids.
 */
export function rememberGmailContext(userId, patch = {}) {
  const uid = String(userId || "").trim();
  if (!uid) return;
  const prev = gmailContextByUser.get(uid) || {};
  const next = {
    messageId:
      patch.messageId != null && String(patch.messageId).trim()
        ? String(patch.messageId).trim()
        : prev.messageId || null,
    threadId:
      patch.threadId != null && String(patch.threadId).trim()
        ? String(patch.threadId).trim()
        : prev.threadId || null,
    subject:
      patch.subject != null && String(patch.subject).trim()
        ? String(patch.subject).trim()
        : prev.subject || null,
    savedAt: Date.now(),
  };
  if (!next.messageId && !next.threadId && !next.subject) return;
  gmailContextByUser.set(uid, next);
}

export function getGmailContext(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const entry = gmailContextByUser.get(uid);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > 12 * 60 * 60 * 1000) {
    gmailContextByUser.delete(uid);
    return null;
  }
  return {
    messageId: entry.messageId || null,
    threadId: entry.threadId || null,
    subject: entry.subject || null,
  };
}

export function clearGmailContext(userId) {
  gmailContextByUser.delete(String(userId || ""));
}

export function setPendingAction(userId, action) {
  const uid = String(userId || "").trim();
  if (!uid || !action?.toolName) return;
  pendingActionByUser.set(uid, {
    toolName: String(action.toolName),
    args: action.args && typeof action.args === "object" ? action.args : {},
    userMessage: String(action.userMessage || ""),
    integration: action.integration || null,
    preview: String(action.preview || ""),
    awaitingEdit: Boolean(action.awaitingEdit),
    savedAt: Date.now(),
  });
}

export function getPendingAction(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const entry = pendingActionByUser.get(uid);
  if (!entry) return null;
  // Drop after 30 minutes.
  if (Date.now() - entry.savedAt > 30 * 60 * 1000) {
    pendingActionByUser.delete(uid);
    return null;
  }
  return { ...entry };
}

export function updatePendingAction(userId, patch = {}) {
  const uid = String(userId || "").trim();
  if (!uid) return;
  const prev = getPendingAction(uid);
  if (!prev) return;
  setPendingAction(uid, {
    ...prev,
    ...patch,
    args: patch.args !== undefined ? patch.args : prev.args,
  });
}

export function clearPendingAction(userId) {
  pendingActionByUser.delete(String(userId || ""));
}
