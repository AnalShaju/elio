import { startGoogleCalendarConnect } from "./lib/integrations/calendarConnect.js";
import { startGoogleTasksConnect } from "./lib/integrations/tasksConnect.js";
import { startGoogleDocsConnect } from "./lib/integrations/docsConnect.js";
import { startGithubConnect } from "./lib/integrations/githubConnect.js";
import { startGoogleDriveConnect } from "./lib/integrations/driveConnect.js";

const HELP_REPLY =
  "i can chat, pull live info (weather/news/prices), remember useful stuff, and once linked — google calendar, tasks, docs, drive, and github.\n\n" +
  "try: add dentist friday 5pm · create a doc about ai in farming · find my resume in drive · list my github repos · weather in bangalore\n\n" +
  "if something isn't linked yet i'll drop a connect button under the chat. /about if you want who i am.";

const ABOUT_REPLY =
  "elio — a personal assistant in telegram. remembers what you'd otherwise repeat, and actually does things through your connected tools instead of just talking about them.\n\n" +
  "not a companion, not a therapist, not customer support. fast, a little dry, gets it done. still in beta.";

export async function registerBotMenu(bot) {
  await bot.telegram.setMyCommands([
    { command: "help", description: "See what Elio can do" },
    { command: "about", description: "Learn about Elio" },
    { command: "connect_calendar", description: "Connect your Google Calendar" },
    { command: "connect_tasks", description: "Connect your Google Tasks" },
    { command: "connect_docs", description: "Connect your Google Docs" },
    { command: "connect_github", description: "Connect your GitHub" },
    { command: "connect_drive", description: "Connect your Google Drive" },
  ]);
}

export function registerCommands(
  bot,
  sendEventReply,
  sendErrorReply,
  onCalendarConnect,
  onTasksConnect,
  onDocsConnect,
  onGithubConnect,
  onGdriveConnect,
) {
  bot.command("help", async (ctx) => {
    try {
      await ctx.reply(HELP_REPLY, {
        disable_web_page_preview: true,
        link_preview_options: { is_disabled: true },
      });
    } catch (err) {
      console.error("Error:", err.message);
      await sendErrorReply(ctx, "/help");
    }
  });

  bot.command("about", async (ctx) => {
    try {
      await ctx.reply(ABOUT_REPLY, {
        disable_web_page_preview: true,
        link_preview_options: { is_disabled: true },
      });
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

  bot.command("connect_docs", async (ctx) => {
    try {
      const userId = String(ctx.from.id);
      const started = await startGoogleDocsConnect(userId);
      if (started?.alreadyConnected) {
        await ctx.reply(
          "you're already linked to google docs — just tell me what to create or find",
        );
        if (typeof onDocsConnect === "function") {
          void onDocsConnect(ctx, started);
        }
        return;
      }

      if (!started?.link) {
        console.error("connect_docs: could not start OAuth link");
        await ctx.reply(
          "couldn't start the docs connection, try again in a bit",
        );
        return;
      }

      await ctx.reply(
        "tap Connect below to link your google docs — once you're done, i'll finish what you asked",
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: "Connect Google Docs", url: started.link }],
            ],
          },
          disable_web_page_preview: true,
          link_preview_options: { is_disabled: true },
        },
      );

      if (typeof onDocsConnect === "function") {
        void onDocsConnect(ctx, started);
      }
    } catch (err) {
      console.error(
        "connect_docs failed:",
        err.message,
        err.cause?.message || "",
      );
      try {
        await ctx.reply(
          "couldn't start the docs connection, try again in a bit",
        );
      } catch {
        // give up
      }
    }
  });

  bot.command("connect_github", async (ctx) => {
    try {
      const userId = String(ctx.from.id);
      const started = await startGithubConnect(userId);
      if (started?.alreadyConnected) {
        await ctx.reply(
          "you're already linked to github — just tell me what to do",
        );
        if (typeof onGithubConnect === "function") {
          void onGithubConnect(ctx, started);
        }
        return;
      }

      if (!started?.link) {
        console.error("connect_github: could not start OAuth link");
        await ctx.reply(
          "couldn't start the github connection, try again in a bit",
        );
        return;
      }

      await ctx.reply(
        "tap Connect below to link your github — once you're done, i'll finish what you asked",
        {
          reply_markup: {
            inline_keyboard: [[{ text: "Connect GitHub", url: started.link }]],
          },
          disable_web_page_preview: true,
          link_preview_options: { is_disabled: true },
        },
      );

      if (typeof onGithubConnect === "function") {
        void onGithubConnect(ctx, started);
      }
    } catch (err) {
      console.error(
        "connect_github failed:",
        err.message,
        err.cause?.message || "",
      );
      try {
        await ctx.reply(
          "couldn't start the github connection, try again in a bit",
        );
      } catch {
        // give up
      }
    }
  });

  bot.command("connect_drive", async (ctx) => {
    try {
      const userId = String(ctx.from.id);
      const started = await startGoogleDriveConnect(userId);
      if (started?.alreadyConnected) {
        await ctx.reply(
          "you're already linked to google drive — just tell me what to do",
        );
        if (typeof onGdriveConnect === "function") {
          void onGdriveConnect(ctx, started);
        }
        return;
      }

      if (!started?.link) {
        console.error("connect_drive: could not start OAuth link");
        await ctx.reply(
          "couldn't start the drive connection, try again in a bit",
        );
        return;
      }

      await ctx.reply(
        "tap Connect below to link your google drive — once you're done, i'll finish what you asked",
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: "Connect Google Drive", url: started.link }],
            ],
          },
          disable_web_page_preview: true,
          link_preview_options: { is_disabled: true },
        },
      );

      if (typeof onGdriveConnect === "function") {
        void onGdriveConnect(ctx, started);
      }
    } catch (err) {
      console.error(
        "connect_drive failed:",
        err.message,
        err.cause?.message || "",
      );
      try {
        await ctx.reply(
          "couldn't start the drive connection, try again in a bit",
        );
      } catch {
        // give up
      }
    }
  });
}
