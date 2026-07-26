import {
  startGoogleCalendarConnect,
} from "./lib/calendarConnect.js";

export async function registerBotMenu(bot) {
  await bot.telegram.setMyCommands([
    { command: "help", description: "See what Elio can do" },
    { command: "about", description: "Learn about Elio" },
    { command: "connect_calendar", description: "Connect your Google Calendar" },
  ]);
}

export function registerCommands(bot, sendEventReply, sendErrorReply, onCalendarConnect) {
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
      const userId = String(ctx.from.id);
      const started = await startGoogleCalendarConnect(userId);
      if (started?.alreadyConnected) {
        await ctx.reply("you're already linked — just tell me what to add");
        if (typeof onCalendarConnect === "function") {
          void onCalendarConnect(ctx, started);
        }
        return;
      }

      if (!started?.link) {
        console.error("connect_calendar: could not start OAuth link");
        await ctx.reply(
          "couldn't start the calendar connection, try again in a bit",
        );
        return;
      }

      // Button under the chat — no menu, no giant Composio preview card.
      await ctx.reply(
        "tap Connect below to link your google calendar — once you're done, i'll finish what you asked",
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: "Connect Google Calendar", url: started.link }],
            ],
          },
          disable_web_page_preview: true,
          link_preview_options: { is_disabled: true },
        },
      );

      if (typeof onCalendarConnect === "function") {
        void onCalendarConnect(ctx, started);
      }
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
