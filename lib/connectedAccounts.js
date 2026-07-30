import { composio } from "./composio.js";

const TOOLKIT_BY_INTEGRATION = {
  calendar: "googlecalendar",
  tasks: "googletasks",
  docs: "googledocs",
  drive: "googledrive",
  github: "github",
};

/** Tool / Composio errors that mean the user must (re)connect OAuth. */
export function isAuthFailureMessage(msg) {
  return /not connected|no connected account|please connect|need(?:s)? to connect|permission(?:s)?(?:\s+need)?|unauthorized|unauthorised|expired|invalid.?grant|\b401\b|\b403\b|re-?auth|revoked|insufficient (?:permission|scope)|access denied|forbidden|invalid.?token|token (?:expired|revoked|invalid)/i.test(
    String(msg || ""),
  );
}

/**
 * Start or force-refresh a Composio OAuth link for a toolkit.
 * @param {{ userId: string|number, authConfigId: string, toolkitSlug: string, force?: boolean, logLabel?: string }} opts
 * @returns {Promise<{ alreadyConnected: boolean, link: string|null, waitForConnection: Function }|null>}
 */
export async function startToolkitOAuthLink({
  userId,
  authConfigId,
  toolkitSlug,
  force = false,
  logLabel = "oauth",
} = {}) {
  if (!composio || !userId || !authConfigId || !toolkitSlug) return null;
  const uid = String(userId);

  const listActive = async () => {
    const accounts = await composio.connectedAccounts.list({
      userIds: [uid],
      toolkitSlugs: [toolkitSlug],
      statuses: ["ACTIVE"],
    });
    return accounts?.items || [];
  };

  if (!force) {
    const active = await listActive();
    if (active.length > 0) {
      return {
        alreadyConnected: true,
        link: null,
        waitForConnection: async () => null,
      };
    }
  }

  // Stale ACTIVE accounts: refresh() re-initiates OAuth and may return a redirect.
  if (force) {
    try {
      const active = await listActive();
      const accountId = active[0]?.id;
      if (
        accountId &&
        typeof composio.connectedAccounts.refresh === "function"
      ) {
        const refreshed = await composio.connectedAccounts.refresh(accountId);
        const link =
          refreshed?.redirectUrl ||
          refreshed?.redirect_url ||
          refreshed?.redirectURL ||
          null;
        if (link) {
          return {
            alreadyConnected: false,
            link,
            waitForConnection: async (timeoutMs = 180000) => {
              const start = Date.now();
              while (Date.now() - start < timeoutMs) {
                await new Promise((r) => setTimeout(r, 2000));
                const items = await listActive();
                if (items.length) return items[0];
              }
              throw new Error("OAuth wait timed out");
            },
          };
        }
      }
    } catch (err) {
      console.error(`${logLabel} refresh failed:`, err.message);
    }
  }

  try {
    const connectionRequest = await composio.connectedAccounts.link(
      uid,
      authConfigId,
      { allowMultiple: true },
    );
    const link =
      connectionRequest.redirectUrl || connectionRequest.redirect_url || null;
    if (!link) return null;

    return {
      alreadyConnected: false,
      link,
      waitForConnection: (timeoutMs = 180000) =>
        connectionRequest.waitForConnection(timeoutMs),
    };
  } catch (err) {
    console.error(
      `${logLabel} link failed:`,
      err.message,
      err.cause?.message || "",
    );
    if (!force && /already connected|multiple connected|active/i.test(err.message)) {
      const active = await listActive();
      if (active.length) {
        return {
          alreadyConnected: true,
          link: null,
          waitForConnection: async () => null,
        };
      }
    }
    return null;
  }
}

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
