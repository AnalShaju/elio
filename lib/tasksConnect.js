import { composio } from "./composio.js";
import { startToolkitOAuthLink } from "./connectedAccounts.js";

const GOOGLE_TASKS_TOOLKIT = "googletasks";

let cachedAuthConfigId = null;

async function resolveGoogleTasksAuthConfigId() {
  if (cachedAuthConfigId) return cachedAuthConfigId;

  const fromEnv = process.env.COMPOSIO_GOOGLETASKS_AUTH_CONFIG_ID?.trim();
  if (fromEnv) {
    cachedAuthConfigId = fromEnv;
    return fromEnv;
  }

  if (!composio) return null;

  const listed = await composio.authConfigs.list({
    toolkit: GOOGLE_TASKS_TOOLKIT,
  });
  const existingId = listed.items?.[0]?.id;
  if (existingId) {
    cachedAuthConfigId = existingId;
    return existingId;
  }

  try {
    const created = await composio.authConfigs.create(GOOGLE_TASKS_TOOLKIT, {
      type: "use_composio_managed_auth",
      name: "Elio Google Tasks",
    });
    if (!created?.id) return null;
    cachedAuthConfigId = created.id;
    return created.id;
  } catch (err) {
    console.error(
      "tasksConnect: could not auto-create auth config:",
      err.message,
    );
    return null;
  }
}

export async function hasActiveTasksConnection(userId) {
  if (!composio || !userId) return false;
  const accounts = await composio.connectedAccounts.list({
    userIds: [String(userId)],
    toolkitSlugs: [GOOGLE_TASKS_TOOLKIT],
    statuses: ["ACTIVE"],
  });
  return (accounts?.items?.length || 0) > 0;
}

export async function startGoogleTasksConnect(userId, { force = false } = {}) {
  if (!composio || !userId) return null;

  const authConfigId = await resolveGoogleTasksAuthConfigId();
  if (!authConfigId) return null;

  return startToolkitOAuthLink({
    userId,
    authConfigId,
    toolkitSlug: GOOGLE_TASKS_TOOLKIT,
    force,
    logLabel: "tasksConnect",
  });
}
