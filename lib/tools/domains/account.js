import { getIntegrationAccountInfo } from "../../integrations/connectedAccounts.js";

const INTEGRATIONS = [
  "calendar",
  "tasks",
  "docs",
  "drive",
  "github",
  "gmail",
];

/** @type {import("../types.js").Tool} */
export const getConnectedAccountInfoTool = {
  name: "get_connected_account_info",
  description:
    "Look up which account is linked for THIS Telegram user only (calendar, tasks, docs, drive, github, or gmail). Privacy: never returns another user's email. Use when the user asks which Gmail/email/account is connected.",
  inputSchema: {
    type: "object",
    properties: {
      integration: {
        type: "string",
        description:
          "One of: calendar, tasks, docs, drive, github, gmail",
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
    // Ignore any model-supplied user id — only the Telegram caller in context.
    const userId = context.userId != null ? String(context.userId) : null;
    if (!userId) {
      return {
        integration,
        connected: false,
        email: null,
        source: null,
        note: "No user id — cannot resolve connected account.",
      };
    }
    const info = await getIntegrationAccountInfo(userId, integration);
    return {
      ...info,
      reply_hint: info.email
        ? `Answer in a short natural Elio sentence that includes ${info.email} (e.g. casually say which mail is linked). Never reply with only the bare email address. Never invent a different address.`
        : info.note,
    };
  },
};

/** @type {import("../types.js").Tool[]} */
export const accountTools = [getConnectedAccountInfoTool];
