import { composio } from "./composio.js";
import {
  getWebhookSecret,
  handleCiTriggerEvent,
} from "./ciWatch.js";

/**
 * Express handler for Composio trigger webhooks.
 * Expects raw body (Buffer) when signature verification is enabled.
 */
export async function handleComposioTriggerWebhook(req, res) {
  if (!composio) {
    res.status(503).json({ ok: false, error: "composio_disabled" });
    return;
  }

  try {
    const secret = getWebhookSecret();
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body.toString("utf8")
      : typeof req.body === "string"
        ? req.body
        : JSON.stringify(req.body ?? {});

    const parseOpts = secret ? { verifySecret: secret } : undefined;
    if (!secret) {
      console.warn(
        "composioTriggerWebhook: no COMPOSIO_WEBHOOK_SECRET — parsing without signature verify",
      );
    }

    const result = await composio.triggers.parse(
      {
        body: rawBody,
        headers: req.headers,
      },
      parseOpts,
    );

    const rawType =
      result?.rawPayload?.type ||
      result?.raw_payload?.type ||
      result?.type ||
      "";

    // Connection lifecycle etc. — acknowledge and ignore.
    if (rawType && rawType !== "composio.trigger.message") {
      res.status(200).json({ ok: true, ignored: rawType });
      return;
    }

    const payload = result?.payload || result;
    const triggerSlug =
      payload?.triggerSlug ||
      payload?.trigger_slug ||
      payload?.metadata?.trigger_slug ||
      result?.rawPayload?.metadata?.trigger_slug;
    const triggerId =
      payload?.triggerId ||
      payload?.trigger_id ||
      payload?.metadata?.trigger_id ||
      result?.rawPayload?.metadata?.trigger_id;
    const userId =
      payload?.userId ||
      payload?.user_id ||
      payload?.metadata?.user_id ||
      result?.rawPayload?.metadata?.user_id;
    const data =
      payload?.payload ||
      payload?.data ||
      result?.rawPayload?.data ||
      {};

    const handled = await handleCiTriggerEvent({
      triggerSlug,
      triggerId,
      userId,
      data,
    });

    res.status(200).json({ ok: true, ...handled });
  } catch (err) {
    console.error("composioTriggerWebhook failed:", err.message);
    // 400 for bad signature; 500 otherwise — still avoid retries storms when possible.
    const status = /signature|verify/i.test(err.message) ? 401 : 500;
    res.status(status).json({ ok: false, error: err.message });
  }
}
