import { composio } from "./composio.js";

const GOOGLE_CONTACTS_TOOLKIT = "googlecontacts";

let cachedAuthConfigId = null;

async function resolveGoogleContactsAuthConfigId() {
  if (cachedAuthConfigId) return cachedAuthConfigId;

  const fromEnv = process.env.COMPOSIO_GOOGLECONTACTS_AUTH_CONFIG_ID?.trim();
  if (fromEnv) {
    cachedAuthConfigId = fromEnv;
    return fromEnv;
  }

  if (!composio) return null;

  const listed = await composio.authConfigs.list({
    toolkit: GOOGLE_CONTACTS_TOOLKIT,
  });
  const existingId = listed.items?.[0]?.id;
  if (existingId) {
    cachedAuthConfigId = existingId;
    return existingId;
  }

  try {
    const created = await composio.authConfigs.create(GOOGLE_CONTACTS_TOOLKIT, {
      type: "use_composio_managed_auth",
      name: "Elio Google Contacts",
    });
    if (!created?.id) return null;
    cachedAuthConfigId = created.id;
    return created.id;
  } catch (err) {
    console.error(
      "contactsConnect: could not auto-create auth config:",
      err.message,
    );
    return null;
  }
}

export { resolveGoogleContactsAuthConfigId };

export async function hasActiveContactsConnection(userId) {
  if (!composio || !userId) return false;
  const accounts = await composio.connectedAccounts.list({
    userIds: [String(userId)],
    toolkitSlugs: [GOOGLE_CONTACTS_TOOLKIT],
    statuses: ["ACTIVE"],
  });
  return (accounts?.items?.length || 0) > 0;
}

// Starts Composio-managed Google Contacts OAuth for this Telegram user.
// Returns { link, waitForConnection, alreadyConnected } or null.
export async function startGoogleContactsConnect(userId) {
  if (!composio || !userId) return null;

  const authConfigId = await resolveGoogleContactsAuthConfigId();
  if (!authConfigId) return null;

  const uid = String(userId);

  if (await hasActiveContactsConnection(uid)) {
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
      "contactsConnect link failed:",
      err.message,
      err.cause?.message || "",
    );
    if (/already connected|multiple connected|active/i.test(err.message)) {
      if (await hasActiveContactsConnection(uid)) {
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
