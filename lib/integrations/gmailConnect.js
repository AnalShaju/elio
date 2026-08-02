import { composio } from "./composio.js";
import { startToolkitOAuthLink } from "./connectedAccounts.js";

const GMAIL_TOOLKIT = "gmail";

let cachedAuthConfigId = null;

async function resolveGmailAuthConfigId() {
  if (cachedAuthConfigId) return cachedAuthConfigId;

  const fromEnv = process.env.COMPOSIO_GMAIL_AUTH_CONFIG_ID?.trim();
  if (fromEnv) {
    cachedAuthConfigId = fromEnv;
    return fromEnv;
  }

  if (!composio) return null;

  const listed = await composio.authConfigs.list({
    toolkit: GMAIL_TOOLKIT,
  });
  const existingId = listed.items?.[0]?.id;
  if (existingId) {
    cachedAuthConfigId = existingId;
    return existingId;
  }

  try {
    const created = await composio.authConfigs.create(GMAIL_TOOLKIT, {
      type: "use_composio_managed_auth",
      name: "Elio Gmail",
    });
    if (!created?.id) return null;
    cachedAuthConfigId = created.id;
    return created.id;
  } catch (err) {
    console.error(
      "gmailConnect: could not auto-create auth config:",
      err.message,
    );
    return null;
  }
}

export async function hasActiveGmailConnection(userId) {
  if (!composio || !userId) return false;
  const accounts = await composio.connectedAccounts.list({
    userIds: [String(userId)],
    toolkitSlugs: [GMAIL_TOOLKIT],
    statuses: ["ACTIVE"],
  });
  return (accounts?.items?.length || 0) > 0;
}

// Starts Composio-managed Gmail OAuth for this Telegram user.
// Pass { force: true } to always mint a Connect link (stale ACTIVE tokens).
// Returns { link, waitForConnection, alreadyConnected } or null.
export async function startGmailConnect(userId, { force = false } = {}) {
  if (!composio || !userId) return null;

  const authConfigId = await resolveGmailAuthConfigId();
  if (!authConfigId) return null;

  return startToolkitOAuthLink({
    userId,
    authConfigId,
    toolkitSlug: GMAIL_TOOLKIT,
    force,
    logLabel: "gmailConnect",
  });
}
