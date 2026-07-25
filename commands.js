import { composio } from "./lib/composio.js";

const GOOGLE_CALENDAR_TOOLKIT = "googlecalendar";

async function resolveGoogleCalendarAuthConfigId() {
  // Prefer an explicit auth config from env if you've set one up in the
  // Composio dashboard. Otherwise look up the first config for the toolkit.
  const fromEnv = process.env.COMPOSIO_GOOGLECALENDAR_AUTH_CONFIG_ID?.trim();
  if (fromEnv) return fromEnv;

  const listed = await composio.authConfigs.list({
    toolkit: GOOGLE_CALENDAR_TOOLKIT,
  });
  return listed.items?.[0]?.id || null;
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
          "connect_calendar: no auth config for toolkit",
          GOOGLE_CALENDAR_TOOLKIT,
        );
        await ctx.reply(
          "couldn't start the calendar connection, try again in a bit",
        );
        return;
      }

      // Starts the OAuth/connect flow for this Telegram user + Google Calendar.
      const connectionRequest = await composio.connectedAccounts.initiate(
        userId,
        authConfigId,
      );
      const link =
        connectionRequest.redirectUrl || connectionRequest.redirect_url;

      if (!link) {
        console.error("connect_calendar: initiate returned no redirect url");
        await ctx.reply(
          "couldn't start the calendar connection, try again in a bit",
        );
        return;
      }

      await ctx.reply(
        `tap this link to connect your google calendar:\n${link}`,
      );
    } catch (err) {
      console.error("connect_calendar failed:", err.message);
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
