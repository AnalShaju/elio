import { composio } from "../integrations/composio.js";

/**
 * Raw Composio execute — identical options body shape to existing run*Tool paths.
 * @param {string} name
 * @param {object} args
 * @param {{ userId: string|number, connectedAccountId?: string|null }} context
 */
export async function executeComposioSlug(name, args, { userId, connectedAccountId }) {
  if (!composio) {
    throw new Error("Composio client is not configured");
  }

  const executeBody = {
    userId: String(userId),
    arguments: args && typeof args === "object" ? args : {},
    dangerouslySkipVersionCheck: true,
  };

  if (connectedAccountId) {
    executeBody.connectedAccountId = connectedAccountId;
  }

  return composio.tools.execute(name, executeBody);
}
