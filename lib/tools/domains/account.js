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
        note: "No user id — cannot resolve connected account.",
      };
    }
    return getIntegrationAccountInfo(context.userId, integration);
  },
};

/** @type {import("../types.js").Tool[]} */
export const accountTools = [getConnectedAccountInfoTool];
