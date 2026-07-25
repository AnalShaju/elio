import { Composio } from "@composio/core";
import dotenv from "dotenv";

dotenv.config();

// Read the Composio key from .env — never hard-coded here.
const apiKey = process.env.COMPOSIO_API_KEY;

// Only connect if the key exists. If it's missing, the bot still runs normally
// and anything that needs Composio can check for a null client first.
const composio = apiKey ? new Composio({ apiKey }) : null;

if (!apiKey) {
  console.warn("COMPOSIO_API_KEY missing — Composio client is disabled");
}

export { composio };
