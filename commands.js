import { composio } from "./lib/composio.js";

const GOOGLE_CALENDAR_TOOLKIT = "googlecalendar";

// Auth config ids barely change — cache so /connect_calendar doesn't list/create
// on every tap after the first successful resolve.
let cachedGoogleCalendarAuthConfigId = null;

async function resolveGoogleCalendarAuthConfigId() {
  if (cachedGoogleCalendarAuthConfigId) return cachedGoogleCalendarAuthConfigId;

  // Prefer an explicit auth config from env if you've set one up in the
  // Composio dashboard.
  const fromEnv = process.env.COMPOSIO_GOOGLECALENDAR_AUTH_CONFIG_ID?.trim();
  if (fromEnv) {
    cachedGoogleCalendarAuthConfigId = fromEnv;
    return fromEnv;
  }

  if (!composio) return null;

  const listed = await composio.authConfigs.list({
    toolkit: GOOGLE_CALENDAR_TOOLKIT,
  });
  const existingId = listed.items?.[0]?.id;
  if (existingId) {
    cachedGoogleCalendarAuthConfigId = existingId;
    return existingId;
  }

  // Best-effort first-time setup. Many project API keys are read-only for
  // auth_configs — in that case create fails and the user must add a Google
  // Calendar auth config in the Composio dashboard (or set
  // COMPOSIO_GOOGLECALENDAR_AUTH_CONFIG_ID).
  try {
    const created = await composio.authConfigs.create(GOOGLE_CALENDAR_TOOLKIT, {
      type: "use_composio_managed_auth",
      name: "Elio Google Calendar",
    });
    if (!created?.id) return null;

    cachedGoogleCalendarAuthConfigId = created.id;
    console.log(
      "Created Composio-managed Google Calendar auth config:",
      created.id,
    );
    return created.id;
  } catch (err) {
    console.error(
      "connect_calendar: could not auto-create auth config:",
      err.message,
    );
    return null;
  }
}

export async function registerBotMenu(bot) {
  await bot.telegram.setMyCommands([
    { command: "help", description: "See what Elio can do" },
    { command: "about", description: "Learn about Elio" },
    { command: "connect_calendar", description: "Connect your Google Calendar" },
  ]);
}

export function registerCommands(bot, sendEventReply, sendErrorReply) {
  bot.command("help", async (ctx) => {
    try {
      await sendEventReply(ctx, { type: "help_command" }, "/help");
    } catch (err) {
      console.error("Error:", err.message);
      await sendErrorReply(ctx, "/help");
    }
  });

  bot.command("about", async (ctx) => {
    try {
      await sendEventReply(ctx, { type: "about_command" }, "/about");
    } catch (err) {
      console.error("Error:", err.message);
      await sendErrorReply(ctx, "/about");
    }
  });

  bot.command("connect_calendar", async (ctx) => {
    try {
      if (!composio) {
        console.error("connect_calendar: COMPOSIO_API_KEY missing");
        await ctx.reply(
          "couldn't start the calendar connection, try again in a bit",
        );
        return;
      }

      // Always Telegram user id (from.id), never chat.id — must match llm.js.
      const userId = String(ctx.from.id);
      const authConfigId = await resolveGoogleCalendarAuthConfigId();
      if (!authConfigId) {
        console.error(
          "connect_calendar: no Google Calendar auth config. Create one in the Composio dashboard (Auth Configs → googlecalendar → managed auth), then set COMPOSIO_GOOGLECALENDAR_AUTH_CONFIG_ID, or give this API key auth_configs write access.",
        );
        await ctx.reply(
          "calendar connect isn't set up on my side yet — try again after it's configured",
        );
        return;
      }

      // link() is the supported path for Composio-managed Google OAuth.
      // initiate() is deprecated for that case and can fail on newer orgs.
      const connectionRequest = await composio.connectedAccounts.link(
        userId,
        authConfigId,
      );
      const link =
        connectionRequest.redirectUrl || connectionRequest.redirect_url;

      if (!link) {
        console.error("connect_calendar: link returned no redirect url");
        await ctx.reply(
          "couldn't start the calendar connection, try again in a bit",
        );
        return;
      }

      await ctx.reply(
        `tap this link to connect your google calendar:\n${link}`,
      );
    } catch (err) {
      console.error(
        "connect_calendar failed:",
        err.message,
        err.cause?.message || "",
      );
      try {
        await ctx.reply(
          "couldn't start the calendar connection, try again in a bit",
        );
      } catch {
        // give up
      }
    }
  });
}
