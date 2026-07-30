import { composio } from "./composio.js";
import { startToolkitOAuthLink } from "./connectedAccounts.js";

const GOOGLE_DRIVE_TOOLKIT = "googledrive";

let cachedAuthConfigId = null;

async function resolveGoogleDriveAuthConfigId() {
  if (cachedAuthConfigId) return cachedAuthConfigId;

  const fromEnv = process.env.COMPOSIO_GOOGLEDRIVE_AUTH_CONFIG_ID?.trim();
  if (fromEnv) {
    cachedAuthConfigId = fromEnv;
    return fromEnv;
  }

  if (!composio) return null;

  const listed = await composio.authConfigs.list({
    toolkit: GOOGLE_DRIVE_TOOLKIT,
  });
  const existingId = listed.items?.[0]?.id;
  if (existingId) {
    cachedAuthConfigId = existingId;
    return existingId;
  }

  try {
    const created = await composio.authConfigs.create(GOOGLE_DRIVE_TOOLKIT, {
      type: "use_composio_managed_auth",
      name: "Elio Google Drive",
    });
    if (!created?.id) return null;
    cachedAuthConfigId = created.id;
    return created.id;
  } catch (err) {
    console.error(
      "driveConnect: could not auto-create auth config:",
      err.message,
    );
    return null;
  }
}

export async function hasActiveDriveConnection(userId) {
  if (!composio || !userId) return false;
  const accounts = await composio.connectedAccounts.list({
    userIds: [String(userId)],
    toolkitSlugs: [GOOGLE_DRIVE_TOOLKIT],
    statuses: ["ACTIVE"],
  });
  return (accounts?.items?.length || 0) > 0;
}

export async function startGoogleDriveConnect(userId, { force = false } = {}) {
  if (!composio || !userId) return null;

  const authConfigId = await resolveGoogleDriveAuthConfigId();
  if (!authConfigId) return null;

  return startToolkitOAuthLink({
    userId,
    authConfigId,
    toolkitSlug: GOOGLE_DRIVE_TOOLKIT,
    force,
    logLabel: "driveConnect",
  });
}
