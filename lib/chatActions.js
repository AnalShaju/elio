/**
 * Telegram chat actions expire ~5s. Keep pulsing until the reply is ready
 * so the "typing…" state doesn't disappear mid-wait.
 */

const DEFAULT_INTERVAL_MS = 4000;

/**
 * @param {object} ctx - Telegraf context
 * @param {"typing"|"upload_photo"|"record_video"|"upload_video"|"record_voice"|"upload_voice"|"upload_document"|"choose_sticker"|"find_location"} [action]
 * @param {number} [intervalMs]
 * @returns {() => void} stop function
 */
export function startChatActionPulse(
  ctx,
  action = "typing",
  intervalMs = DEFAULT_INTERVAL_MS,
) {
  let stopped = false;
  let timer = null;

  const tick = async () => {
    if (stopped || !ctx?.sendChatAction) return;
    try {
      await ctx.sendChatAction(action);
    } catch {
      // optional — chat may be gone
    }
  };

  void tick();
  timer = setInterval(() => {
    void tick();
  }, Math.max(2000, Number(intervalMs) || DEFAULT_INTERVAL_MS));

  return () => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}
