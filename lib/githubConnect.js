import { composio } from "./composio.js";

const GITHUB_TOOLKIT = "github";

let cachedAuthConfigId = null;

async function resolveGithubAuthConfigId() {
  if (cachedAuthConfigId) return cachedAuthConfigId;

  const fromEnv = process.env.COMPOSIO_GITHUB_AUTH_CONFIG_ID?.trim();
  if (fromEnv) {
    cachedAuthConfigId = fromEnv;
    return fromEnv;
  }

  if (!composio) return null;

  const listed = await composio.authConfigs.list({
    toolkit: GITHUB_TOOLKIT,
  });
  const existingId = listed.items?.[0]?.id;
  if (existingId) {
    cachedAuthConfigId = existingId;
    return existingId;
  }

  try {
    const created = await composio.authConfigs.create(GITHUB_TOOLKIT, {
      type: "use_composio_managed_auth",
      name: "Elio GitHub",
    });
    if (!created?.id) return null;
    cachedAuthConfigId = created.id;
    return created.id;
  } catch (err) {
    console.error(
      "githubConnect: could not auto-create auth config:",
      err.message,
    );
    return null;
  }
}

export async function hasActiveGithubConnection(userId) {
  if (!composio || !userId) return false;
  const accounts = await composio.connectedAccounts.list({
    userIds: [String(userId)],
    toolkitSlugs: [GITHUB_TOOLKIT],
    statuses: ["ACTIVE"],
  });
  return (accounts?.items?.length || 0) > 0;
}

// Starts Composio-managed GitHub OAuth for this Telegram user.
// Returns { link, waitForConnection, alreadyConnected } or null.
export async function startGithubConnect(userId) {
  if (!composio || !userId) return null;

  const authConfigId = await resolveGithubAuthConfigId();
  if (!authConfigId) return null;

  const uid = String(userId);

  if (await hasActiveGithubConnection(uid)) {
    return {
      alreadyConnected: true,
      link: null,
      waitForConnection: async () => null,
    };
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
      "githubConnect link failed:",
      err.message,
      err.cause?.message || "",
    );
    if (/already connected|multiple connected|active/i.test(err.message)) {
      if (await hasActiveGithubConnection(uid)) {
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
