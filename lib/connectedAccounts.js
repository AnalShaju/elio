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
 * @returns {Promise<{ integration: string, connected: boolean, accountId: string|null, email: string|null, source: string|null, note: string }>}
 */
export async function getIntegrationAccountInfo(userId, integration) {
  const account = await listActiveConnectedAccount(userId, integration);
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

  let email = await resolveConnectedAccountEmail(account.id);
  let source = email ? integration : null;

  if (!email && integration === "github") {
    email = await resolveEmailViaGithubUser(userId, account.id);
    if (email) source = "github";
  }

  // Tasks/Calendar/Docs tokens often can't expose email; Drive About can.
  if (!email && integration === "drive") {
    email = await resolveEmailViaDriveAbout(userId, account.id);
    if (email) source = "drive";
  }

  if (
    !email &&
    (integration === "tasks" ||
      integration === "calendar" ||
      integration === "docs")
  ) {
    const drive = await listActiveConnectedAccount(userId, "drive");
    if (drive) {
      email = await resolveEmailViaDriveAbout(userId, drive.id);
      if (email) source = "drive";
    }
  }

  if (email) {
    const sameGoogleNote =
      source === "drive" && integration !== "drive"
        ? ` (read via your linked Google Drive — usually the same Google login used for ${integration})`
        : "";
    return {
      integration,
      connected: true,
      accountId: account.id,
      email,
      source,
      note: `Connected account: ${email}${sameGoogleNote}. Tell the user this exact address.`,
    };
  }

  return {
    integration,
    connected: true,
    accountId: account.id,
    email: null,
    source: null,
    note:
      integration === "tasks" || integration === "calendar"
        ? `${integration} is linked, but its OAuth token does not expose the Gmail address. If Google Drive is linked for this user, email can be read from Drive. Otherwise ask them to connect Google Drive once (or reconnect ${integration} after email scope is enabled in Composio). Never invent an address.`
        : "Connected, but no email was available on this account. Never invent an address.",
  };
}
