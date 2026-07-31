import { PostHog } from "posthog-node";
import dotenv from "dotenv";

dotenv.config();

// Read the PostHog details you already saved in .env — never hard-coded here.
const apiKey = process.env.POSTHOG_API_KEY;
const host = process.env.POSTHOG_HOST;

// Only connect if the key exists. If it's missing, the bot still runs normally
// and tracking simply does nothing.
// flushAt: 1 sends each event right away instead of waiting for a batch of 20 —
// important for a low-volume bot that gets restarted a lot, so events are never
// stuck in a queue and lost on shutdown.
const client = apiKey
  ? new PostHog(apiKey, { host, flushAt: 1, flushInterval: 0 })
  : null;

// Reusable helper: record one event for one person.
// Use it anywhere as: track("event_name", chatId, { any: "extra info" }).
// Fire-and-forget — it is never awaited and never throws, so if PostHog is slow
// or down it can never delay or break Elio's reply.
export function track(event, distinctId, properties = {}) {
  if (!client) return;

  try {
    client.capture({
      distinctId: String(distinctId),
      event,
      properties,
    });
  } catch (err) {
    console.error("PostHog track failed:", err.message);
  }
}

// Flush any pending events and close the connection cleanly. Call this on
// shutdown so nothing queued is lost when the bot stops.
export async function shutdownAnalytics() {
  if (!client) return;
  try {
    await client.shutdown();
  } catch (err) {
    console.error("PostHog shutdown failed:", err.message);
  }
}
