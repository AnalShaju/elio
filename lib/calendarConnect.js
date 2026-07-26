import { composio } from "./composio.js";

const GOOGLE_CALENDAR_TOOLKIT = "googlecalendar";

let cachedAuthConfigId = null;

async function resolveGoogleCalendarAuthConfigId() {
  if (cachedAuthConfigId) return cachedAuthConfigId;

  const fromEnv = process.env.COMPOSIO_GOOGLECALENDAR_AUTH_CONFIG_ID?.trim();
  if (fromEnv) {
    cachedAuthConfigId = fromEnv;
    return fromEnv;
  }

  if (!composio) return null;

  const listed = await composio.authConfigs.list({
    toolkit: GOOGLE_CALENDAR_TOOLKIT,
  });
  const existingId = listed.items?.[0]?.id;
  if (existingId) {
    cachedAuthConfigId = existingId;
    return existingId;
  }

  try {
    const created = await composio.authConfigs.create(GOOGLE_CALENDAR_TOOLKIT, {
      type: "use_composio_managed_auth",
      name: "Elio Google Calendar",
    });
    if (!created?.id) return null;
    cachedAuthConfigId = created.id;
    return created.id;
  } catch (err) {
    console.error(
      "calendarConnect: could not auto-create auth config:",
      err.message,
    );
    return null;
  }
}

export async function hasActiveCalendarConnection(userId) {
  if (!composio || !userId) return false;
  const accounts = await composio.connectedAccounts.list({
    userIds: [String(userId)],
    toolkitSlugs: [GOOGLE_CALENDAR_TOOLKIT],
    statuses: ["ACTIVE"],
  });
  return (accounts?.items?.length || 0) > 0;
}

// Starts Composio-managed Google OAuth for this Telegram user.
// Returns { link, waitForConnection, alreadyConnected } or null.
export async function startGoogleCalendarConnect(userId) {
  if (!composio || !userId) return null;

  const authConfigId = await resolveGoogleCalendarAuthConfigId();
  if (!authConfigId) return null;

  const uid = String(userId);

  // Already linked — caller should just run the pending calendar ask.
  if (await hasActiveCalendarConnection(uid)) {
    return {
      alreadyConnected: true,
      link: null,
      waitForConnection: async () => null,
    };
  }

  try {
    // allowMultiple: a previous INITIATED attempt must not block a new link.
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
      "calendarConnect link failed:",
      err.message,
      err.cause?.message || "",
    );
    // If Composio says they're already connected, treat as success.
    if (/already connected|multiple connected|active/i.test(err.message)) {
      if (await hasActiveCalendarConnection(uid)) {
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
