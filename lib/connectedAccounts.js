import { composio } from "./composio.js";

const TOOLKIT_BY_INTEGRATION = {
  calendar: "googlecalendar",
  tasks: "googletasks",
  docs: "googledocs",
  drive: "googledrive",
  github: "github",
};

function pickEmailFromObject(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 4) return null;
  for (const key of [
    "email",
    "email_address",
    "emailAddress",
    "user_email",
    "userEmail",
    "account_email",
    "accountEmail",
  ]) {
    const v = obj[key];
    if (typeof v === "string" && v.includes("@")) return v.trim();
  }
  for (const v of Object.values(obj)) {
    if (typeof v === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) {
      return v.trim();
    }
    if (v && typeof v === "object") {
      const nested = pickEmailFromObject(v, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Best-effort email from a Composio connected account (metadata or Google userinfo).
 * Tasks-only OAuth often has no email scope — then returns null.
 */
export async function resolveConnectedAccountEmail(accountId) {
  if (!composio || !accountId) return null;
  try {
    const detail = await composio.connectedAccounts.get(accountId);
    const fromMeta =
      pickEmailFromObject(detail?.data) ||
      pickEmailFromObject(detail?.params) ||
      pickEmailFromObject(detail?.state?.val) ||
      (typeof detail?.alias === "string" && detail.alias.includes("@")
        ? detail.alias.trim()
        : null);
    if (fromMeta) return fromMeta;

    const token =
      detail?.state?.val?.access_token || detail?.data?.access_token || null;
    if (!token) return null;

    for (const url of [
      "https://www.googleapis.com/oauth2/v2/userinfo",
      "https://openidconnect.googleapis.com/v1/userinfo",
    ]) {
      try {
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) continue;
        const body = await res.json();
        if (typeof body?.email === "string" && body.email.includes("@")) {
          return body.email.trim();
        }
      } catch {
        // try next
      }
    }
  } catch (err) {
    console.error("resolveConnectedAccountEmail failed:", err.message);
  }
  return null;
}

export async function listActiveConnectedAccount(userId, integration) {
  if (!composio || !userId || !integration) return null;
  const toolkit = TOOLKIT_BY_INTEGRATION[integration];
  if (!toolkit) return null;
  try {
    const accounts = await composio.connectedAccounts.list({
      userIds: [String(userId)],
      toolkitSlugs: [toolkit],
      statuses: ["ACTIVE"],
    });
    return accounts?.items?.[0] || null;
  } catch (err) {
    console.error("listActiveConnectedAccount failed:", err.message);
    return null;
  }
}

/**
 * @returns {Promise<{ integration: string, connected: boolean, accountId: string|null, email: string|null, note: string }>}
 */
export async function getIntegrationAccountInfo(userId, integration) {
  const account = await listActiveConnectedAccount(userId, integration);
  if (!account) {
    return {
      integration,
      connected: false,
      accountId: null,
      email: null,
      note: `${integration} is not connected for this user.`,
    };
  }

  const email = await resolveConnectedAccountEmail(account.id);
  if (email) {
    return {
      integration,
      connected: true,
      accountId: account.id,
      email,
      note: `Connected Google account email: ${email}`,
    };
  }

  return {
    integration,
    connected: true,
    accountId: account.id,
    email: null,
    note:
      "Connected, but this OAuth link does not share the Gmail address (Tasks scope only). Tell the user honestly you cannot see which Gmail — they should check the Google account used when they tapped Connect, or reconnect after email scope is enabled. Never invent 'primary gmail'.",
  };
}
