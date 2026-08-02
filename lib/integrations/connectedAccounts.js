import { composio } from "./composio.js";

const TOOLKIT_BY_INTEGRATION = {
  calendar: "googlecalendar",
  tasks: "googletasks",
  docs: "googledocs",
  drive: "googledrive",
  github: "github",
  gmail: "gmail",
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

function emailFromIdToken(idToken) {
  if (!idToken || typeof idToken !== "string") return null;
  const parts = idToken.split(".");
  if (parts.length < 2) return null;
  for (const encoding of ["base64url", "base64"]) {
    try {
      const json = Buffer.from(parts[1], encoding).toString("utf8");
      const payload = JSON.parse(json);
      if (typeof payload.email === "string" && payload.email.includes("@")) {
        return payload.email.trim();
      }
    } catch {
      // try next encoding
    }
  }
  return null;
}

function extractEmailFromDriveAbout(data) {
  if (!data || typeof data !== "object") return null;
  return (
    data.user?.emailAddress ||
    data.user?.email ||
    data.emailAddress ||
    data.data?.user?.emailAddress ||
    data.response_data?.user?.emailAddress ||
    data.response?.user?.emailAddress ||
    pickEmailFromObject(data)
  );
}

/**
 * Composio access tokens are often not valid for direct Google userinfo calls.
 * Drive About works through Composio execute and returns user.emailAddress.
 */
async function resolveEmailViaDriveAbout(userId, connectedAccountId) {
  if (!composio || !userId || !connectedAccountId) return null;
  if (!(await accountBelongsToUser(connectedAccountId, userId))) return null;
  try {
    const result = await composio.tools.execute("GOOGLEDRIVE_GET_ABOUT", {
      userId: String(userId),
      connectedAccountId,
      arguments: { fields: "user" },
      dangerouslySkipVersionCheck: true,
    });
    if (result?.successful === false) return null;
    return extractEmailFromDriveAbout(result?.data);
  } catch (err) {
    console.error("Drive About email lookup failed:", err.message);
    return null;
  }
}

async function resolveEmailViaGithubUser(userId, connectedAccountId) {
  if (!composio || !userId || !connectedAccountId) return null;
  if (!(await accountBelongsToUser(connectedAccountId, userId))) return null;
  try {
    const result = await composio.tools.execute(
      "GITHUB_GET_THE_AUTHENTICATED_USER",
      {
        userId: String(userId),
        connectedAccountId,
        arguments: {},
        dangerouslySkipVersionCheck: true,
      },
    );
    if (result?.successful === false) return null;
    const data = result?.data || {};
    return (
      data.email ||
      data.user?.email ||
      data.login ||
      data.user?.login ||
      pickEmailFromObject(data)
    );
  } catch (err) {
    console.error("GitHub user lookup failed:", err.message);
    return null;
  }
}

async function resolveEmailViaGmailProfile(userId, connectedAccountId) {
  if (!composio || !userId || !connectedAccountId) return null;
  if (!(await accountBelongsToUser(connectedAccountId, userId))) return null;
  try {
    const result = await composio.tools.execute("GMAIL_GET_PROFILE", {
      userId: String(userId),
      connectedAccountId,
      arguments: { user_id: "me" },
      dangerouslySkipVersionCheck: true,
    });
    if (result?.successful === false) return null;
    const data = result?.data || {};
    return (
      data.emailAddress ||
      data.email_address ||
      data.email ||
      data.profile?.emailAddress ||
      pickEmailFromObject(data)
    );
  } catch (err) {
    console.error("Gmail profile email lookup failed:", err.message);
    return null;
  }
}

/**
 * Best-effort email from a Composio connected account.
 * Prefer id_token / metadata; Google userinfo often fails on Composio proxy tokens.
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

    const idToken =
      detail?.data?.id_token ||
      detail?.state?.val?.id_token ||
      detail?.params?.id_token ||
      null;
    const fromJwt = emailFromIdToken(idToken);
    if (fromJwt) return fromJwt;
  } catch (err) {
    console.error("resolveConnectedAccountEmail failed:", err.message);
  }
  return null;
}

export async function listActiveConnectedAccount(userId, integration) {
  if (!composio || !userId || !integration) return null;
  const toolkit = TOOLKIT_BY_INTEGRATION[integration];
  if (!toolkit) return null;
  const uid = String(userId);
  try {
    const accounts = await composio.connectedAccounts.list({
      userIds: [uid],
      toolkitSlugs: [toolkit],
      statuses: ["ACTIVE"],
    });
    const item = accounts?.items?.[0] || null;
    if (!item?.id) return null;
    // Defense in depth: never use an account we cannot prove belongs to this user.
    if (!(await accountBelongsToUser(item.id, uid))) return null;
    return item;
  } catch (err) {
    console.error("listActiveConnectedAccount failed:", err.message);
    return null;
  }
}

/**
 * Privacy: only the Telegram user who linked an account may read it.
 * Verifies Composio still associates accountId with this userId.
 */
export async function accountBelongsToUser(accountId, userId) {
  if (!composio || !accountId || !userId) return false;
  const uid = String(userId);
  const id = String(accountId);
  try {
    const byIds = await composio.connectedAccounts.list({
      userIds: [uid],
      connectedAccountIds: [id],
      statuses: ["ACTIVE"],
    });
    if ((byIds?.items || []).some((a) => a.id === id)) return true;

    // Fallback if connectedAccountIds filter is unsupported.
    const listed = await composio.connectedAccounts.list({
      userIds: [uid],
      statuses: ["ACTIVE"],
      limit: 50,
    });
    return (listed?.items || []).some((a) => a.id === id);
  } catch (err) {
    console.error("accountBelongsToUser failed:", err.message);
    return false;
  }
}

/**
 * @returns {Promise<{ integration: string, connected: boolean, accountId: string|null, email: string|null, source: string|null, note: string }>}
 */
export async function getIntegrationAccountInfo(userId, integration) {
  const uid = userId != null ? String(userId).trim() : "";
  if (!uid) {
    return {
      integration,
      connected: false,
      accountId: null,
      email: null,
      source: null,
      note: "No user id — cannot resolve connected account.",
    };
  }

  const account = await listActiveConnectedAccount(uid, integration);
  if (!account) {
    return {
      integration,
      connected: false,
      accountId: null,
      email: null,
      source: null,
      note: `${integration} is not connected for this user.`,
    };
  }

  // Only this Telegram user's own linked account — never another user's.
  if (!(await accountBelongsToUser(account.id, uid))) {
    return {
      integration,
      connected: false,
      accountId: null,
      email: null,
      source: null,
      note: "Account ownership check failed — refusing to read email.",
    };
  }

  let email = await resolveConnectedAccountEmail(account.id);
  let source = email ? integration : null;

  if (!email && integration === "github") {
    email = await resolveEmailViaGithubUser(uid, account.id);
    if (email) source = "github";
  }

  if (!email && integration === "gmail") {
    email = await resolveEmailViaGmailProfile(uid, account.id);
    if (email) source = "gmail";
  }

  // Tasks/Calendar/Docs tokens often can't expose email; Drive About can —
  // but only this same user's Drive connection.
  if (!email && integration === "drive") {
    email = await resolveEmailViaDriveAbout(uid, account.id);
    if (email) source = "drive";
  }

  if (
    !email &&
    (integration === "tasks" ||
      integration === "calendar" ||
      integration === "docs")
  ) {
    const drive = await listActiveConnectedAccount(uid, "drive");
    if (drive && (await accountBelongsToUser(drive.id, uid))) {
      email = await resolveEmailViaDriveAbout(uid, drive.id);
      if (email) source = "drive";
    }
  }

  // Also keep Gmail profile fallback when Drive isn't linked.
  if (
    !email &&
    (integration === "tasks" ||
      integration === "calendar" ||
      integration === "docs")
  ) {
    const gmail = await listActiveConnectedAccount(uid, "gmail");
    if (gmail && (await accountBelongsToUser(gmail.id, uid))) {
      email = await resolveEmailViaGmailProfile(uid, gmail.id);
      if (email) source = "gmail";
    }
  }

  if (email) {
    const sameGoogleNote =
      source === "drive" && integration !== "drive"
        ? ` (from your own linked Google Drive for this Telegram account)`
        : source === "gmail" && integration !== "gmail"
          ? ` (from your own linked Gmail for this Telegram account)`
          : "";
    return {
      integration,
      connected: true,
      // Do not expose internal Composio account ids to the model/user.
      accountId: null,
      email,
      source,
      note: `This user's own connected account email is ${email}${sameGoogleNote}. Reply in natural chat (one short friendly line that includes that email). Never send only the bare address. Never share another person's email.`,
    };
  }

  return {
    integration,
    connected: true,
    accountId: null,
    email: null,
    source: null,
    note:
      integration === "tasks" ||
      integration === "calendar" ||
      integration === "docs"
        ? `${integration} is linked for this user, but email is not available on that link. If their own Drive or Gmail is linked, email can be read from those. Never invent an address. Never mention any other user's account.`
        : "Connected for this user, but no email was available. Never invent an address. Never mention any other user's account.",
  };
}
