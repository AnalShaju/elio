import { startGoogleCalendarConnect } from "./lib/calendarConnect.js";
import { startGoogleTasksConnect } from "./lib/tasksConnect.js";
import { startGoogleContactsConnect } from "./lib/contactsConnect.js";

export async function registerBotMenu(bot) {
  await bot.telegram.setMyCommands([
    { command: "help", description: "See what Elio can do" },
    { command: "about", description: "Learn about Elio" },
    { command: "connect_calendar", description: "Connect your Google Calendar" },
    { command: "connect_tasks", description: "Connect your Google Tasks" },
    {
      command: "connect_contacts",
      description: "Connect your Google Contacts",
    },
  ]);
}

export function registerCommands(
  bot,
  sendEventReply,
  sendErrorReply,
  onCalendarConnect,
  onTasksConnect,
  onContactsConnect,
) {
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

  bot.command("connect_tasks", async (ctx) => {
    try {
      const userId = String(ctx.from.id);
      const started = await startGoogleTasksConnect(userId);
      if (started?.alreadyConnected) {
        await ctx.reply(
          "you're already linked to google tasks — just tell me what to add",
        );
        if (typeof onTasksConnect === "function") {
          void onTasksConnect(ctx, started);
        }
        return;
      }

      if (!started?.link) {
        console.error("connect_tasks: could not start OAuth link");
        await ctx.reply(
          "couldn't start the tasks connection, try again in a bit",
        );
        return;
      }

      await ctx.reply(
        "tap Connect below to link your google tasks — once you're done, i'll finish what you asked",
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: "Connect Google Tasks", url: started.link }],
            ],
          },
          disable_web_page_preview: true,
          link_preview_options: { is_disabled: true },
        },
      );

      if (typeof onTasksConnect === "function") {
        void onTasksConnect(ctx, started);
      }
    } catch (err) {
      console.error(
        "connect_tasks failed:",
        err.message,
        err.cause?.message || "",
      );
      try {
        await ctx.reply(
          "couldn't start the tasks connection, try again in a bit",
        );
      } catch {
        // give up
      }
    }
  });

  bot.command("connect_contacts", async (ctx) => {
    try {
      const userId = String(ctx.from.id);
      const started = await startGoogleContactsConnect(userId);
      if (started?.alreadyConnected) {
        await ctx.reply(
          "you're already linked to google contacts — just tell me who to find or save",
        );
        if (typeof onContactsConnect === "function") {
          void onContactsConnect(ctx, started);
        }
        return;
      }

      if (!started?.link) {
        console.error("connect_contacts: could not start OAuth link");
        await ctx.reply(
          "couldn't start the contacts connection, try again in a bit",
        );
        return;
      }

      await ctx.reply(
        "tap Connect below to link your google contacts — once you're done, i'll finish what you asked",
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: "Connect Google Contacts", url: started.link }],
            ],
          },
          disable_web_page_preview: true,
          link_preview_options: { is_disabled: true },
        },
      );

      if (typeof onContactsConnect === "function") {
        void onContactsConnect(ctx, started);
      }
    } catch (err) {
      console.error(
        "connect_contacts failed:",
        err.message,
        err.cause?.message || "",
      );
      try {
        await ctx.reply(
          "couldn't start the contacts connection, try again in a bit",
        );
      } catch {
        // give up
      }
    }
  });
}
