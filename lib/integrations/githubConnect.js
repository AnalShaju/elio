import { composio } from "./composio.js";
import { startToolkitOAuthLink } from "./connectedAccounts.js";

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

  try {
    const listed = await composio.authConfigs.list({
      toolkit: GITHUB_TOOLKIT,
    });
    const existingId = listed.items?.[0]?.id;
    if (existingId) {
      cachedAuthConfigId = existingId;
      return existingId;
    }
  } catch (err) {
    console.error("githubConnect: list auth configs failed:", err.message);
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

export async function startGithubConnect(userId, { force = false } = {}) {
  if (!composio || !userId) return null;

  const authConfigId = await resolveGithubAuthConfigId();
  if (!authConfigId) return null;

  return startToolkitOAuthLink({
    userId,
    authConfigId,
    toolkitSlug: GITHUB_TOOLKIT,
    force,
    logLabel: "githubConnect",
  });
}
