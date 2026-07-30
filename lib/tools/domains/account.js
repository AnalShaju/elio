import { getIntegrationAccountInfo } from "../../connectedAccounts.js";

const INTEGRATIONS = ["calendar", "tasks", "docs", "drive", "github"];

/** @type {import("../types.js").Tool} */
export const getConnectedAccountInfoTool = {
  name: "get_connected_account_info",
  description:
    "Look up which Google/GitHub account is linked for calendar, tasks, docs, drive, or github. Use when the user asks which Gmail/email/account is connected.",
  inputSchema: {
    type: "object",
    properties: {
      integration: {
        type: "string",
        description: "One of: calendar, tasks, docs, drive, github",
        enum: INTEGRATIONS,
      },
    },
    required: ["integration"],
  },
  async execute(args, context = {}) {
    const raw = String(args?.integration || "tasks")
      .trim()
      .toLowerCase();
    const integration = INTEGRATIONS.includes(raw) ? raw : "tasks";
    if (!context.userId) {
      return {
        integration,
        connected: false,
        email: null,
        source: null,
        note: "No user id — cannot resolve connected account.",
      };
    }
    const info = await getIntegrationAccountInfo(context.userId, integration);
    return {
      ...info,
      // Make the model prefer stating the address when present.
      reply_hint: info.email
        ? `Say the connected account is ${info.email}.`
        : info.note,
    };
  },
};

/** @type {import("../types.js").Tool[]} */
export const accountTools = [getConnectedAccountInfoTool];
