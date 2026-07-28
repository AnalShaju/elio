import { composio } from "./composio.js";

const GOOGLE_DOCS_TOOLKIT = "googledocs";

let cachedAuthConfigId = null;

async function resolveGoogleDocsAuthConfigId() {
  if (cachedAuthConfigId) return cachedAuthConfigId;

  const fromEnv = process.env.COMPOSIO_GOOGLEDOCS_AUTH_CONFIG_ID?.trim();
  if (fromEnv) {
    cachedAuthConfigId = fromEnv;
    return fromEnv;
  }

  if (!composio) return null;

  const listed = await composio.authConfigs.list({
    toolkit: GOOGLE_DOCS_TOOLKIT,
  });
  const existingId = listed.items?.[0]?.id;
  if (existingId) {
    cachedAuthConfigId = existingId;
    return existingId;
  }

  try {
    const created = await composio.authConfigs.create(GOOGLE_DOCS_TOOLKIT, {
      type: "use_composio_managed_auth",
      name: "Elio Google Docs",
    });
    if (!created?.id) return null;
    cachedAuthConfigId = created.id;
    return created.id;
  } catch (err) {
    console.error(
      "docsConnect: could not auto-create auth config:",
      err.message,
    );
    return null;
  }
}

export async function hasActiveDocsConnection(userId) {
  if (!composio || !userId) return false;
  const accounts = await composio.connectedAccounts.list({
    userIds: [String(userId)],
    toolkitSlugs: [GOOGLE_DOCS_TOOLKIT],
    statuses: ["ACTIVE"],
  });
  return (accounts?.items?.length || 0) > 0;
}

// Starts Composio-managed Google Docs OAuth for this Telegram user.
// Returns { link, waitForConnection, alreadyConnected } or null.
export async function startGoogleDocsConnect(userId) {
  if (!composio || !userId) return null;

  const authConfigId = await resolveGoogleDocsAuthConfigId();
  if (!authConfigId) return null;

  const uid = String(userId);

  if (await hasActiveDocsConnection(uid)) {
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
      "docsConnect link failed:",
      err.message,
      err.cause?.message || "",
    );
    if (/already connected|multiple connected|active/i.test(err.message)) {
      if (await hasActiveDocsConnection(uid)) {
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
