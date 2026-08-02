import { startGoogleCalendarConnect } from "./lib/integrations/calendarConnect.js";
import { startGoogleTasksConnect } from "./lib/integrations/tasksConnect.js";
import { startGoogleDocsConnect } from "./lib/integrations/docsConnect.js";
import { startGithubConnect } from "./lib/integrations/githubConnect.js";
import { startGoogleDriveConnect } from "./lib/integrations/driveConnect.js";
import { startGmailConnect } from "./lib/integrations/gmailConnect.js";

const HELP_REPLY =
  "Elio is your personal assistant in Telegram — chat, remember useful stuff, and actually do things once your tools are linked.\n\n" +
  "Calendar & tasks: add dentist Friday 5pm · what's on my list · remind me tonight\n" +
  "Docs & Drive: create a doc about the meeting · find my resume in Drive · trash that file\n" +
  "Gmail: summarize unread · search inbox · draft/send/reply/forward\n" +
  "GitHub: why did CI fail · list open PRs · open an issue\n\n" +
  "Connect: /connect_calendar · /connect_tasks · /connect_docs · /connect_drive · /connect_gmail · /connect_github · /about";

const ABOUT_REPLY =
  "Elio — a personal assistant in Telegram. Remembers what you'd otherwise repeat, and actually does things through your connected tools instead of just talking about them.\n\n" +
  "Not a companion, not a therapist, not customer support. Fast, a little dry, gets it done. Still in beta.";

export async function registerBotMenu(bot) {
  await bot.telegram.setMyCommands([
    { command: "help", description: "See what Elio can do" },
    { command: "about", description: "Learn about Elio" },
    { command: "connect_calendar", description: "Connect your Google Calendar" },
    { command: "connect_tasks", description: "Connect your Google Tasks" },
    { command: "connect_docs", description: "Connect your Google Docs" },
    { command: "connect_github", description: "Connect your GitHub" },
    { command: "connect_drive", description: "Connect your Google Drive" },
    { command: "connect_gmail", description: "Connect your Gmail" },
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
  onGmailConnect,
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
        await ctx.reply("You're already linked — just tell me what to add");
        if (typeof onCalendarConnect === "function") {
          void onCalendarConnect(ctx, started);
        }
        return;
      }

      if (!started?.link) {
        console.error("connect_calendar: could not start OAuth link");
        await ctx.reply(
          "Couldn't start the calendar connection, try again in a bit",
        );
        return;
      }

      await ctx.reply(
        "Tap Connect below to link your Google Calendar — once you're done, I'll finish what you asked",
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
          "Couldn't start the calendar connection, try again in a bit",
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
          "You're already linked to google tasks — just tell me what to add",
        );
        if (typeof onTasksConnect === "function") {
          void onTasksConnect(ctx, started);
        }
        return;
      }

      if (!started?.link) {
        console.error("connect_tasks: could not start OAuth link");
        await ctx.reply(
          "Couldn't start the tasks connection, try again in a bit",
        );
        return;
      }

      await ctx.reply(
        "Tap Connect below to link your Google Tasks — once you're done, I'll finish what you asked",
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
          "Couldn't start the tasks connection, try again in a bit",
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
          "You're already linked to google docs — just tell me what to create or find",
        );
        if (typeof onDocsConnect === "function") {
          void onDocsConnect(ctx, started);
        }
        return;
      }

      if (!started?.link) {
        console.error("connect_docs: could not start OAuth link");
        await ctx.reply(
          "Couldn't start the docs connection, try again in a bit",
        );
        return;
      }

      await ctx.reply(
        "Tap Connect below to link your Google Docs — once you're done, I'll finish what you asked",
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
          "Couldn't start the docs connection, try again in a bit",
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
          "You're already linked to github — just tell me what to do",
        );
        if (typeof onGithubConnect === "function") {
          void onGithubConnect(ctx, started);
        }
        return;
      }

      if (!started?.link) {
        console.error("connect_github: could not start OAuth link");
        await ctx.reply(
          "Couldn't start the github connection, try again in a bit",
        );
        return;
      }

      await ctx.reply(
        "Tap Connect below to link your GitHub — once you're done, I'll finish what you asked",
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
          "Couldn't start the github connection, try again in a bit",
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
          "You're already linked to google drive — just tell me what to find or save",
        );
        if (typeof onGdriveConnect === "function") {
          void onGdriveConnect(ctx, started);
        }
        return;
      }

      if (!started?.link) {
        console.error("connect_drive: could not start OAuth link");
        await ctx.reply(
          "Couldn't start the drive connection, try again in a bit",
        );
        return;
      }

      await ctx.reply(
        "Tap Connect below to link your Google Drive — once you're done, I'll finish what you asked",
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
          "Couldn't start the drive connection, try again in a bit",
        );
      } catch {
        // give up
      }
    }
  });

  bot.command("connect_gmail", async (ctx) => {
    try {
      const userId = String(ctx.from.id);
      const started = await startGmailConnect(userId);
      if (started?.alreadyConnected) {
        await ctx.reply(
          "You're already linked to gmail — just tell me what to read or send",
        );
        if (typeof onGmailConnect === "function") {
          void onGmailConnect(ctx, started);
        }
        return;
      }

      if (!started?.link) {
        console.error("connect_gmail: could not start OAuth link");
        await ctx.reply(
          "Couldn't start the gmail connection, try again in a bit",
        );
        return;
      }

      await ctx.reply(
        "Tap Connect below to link your Gmail — once you're done, I'll finish what you asked",
        {
          reply_markup: {
            inline_keyboard: [[{ text: "Connect Gmail", url: started.link }]],
          },
          disable_web_page_preview: true,
          link_preview_options: { is_disabled: true },
        },
      );

      if (typeof onGmailConnect === "function") {
        void onGmailConnect(ctx, started);
      }
    } catch (err) {
      console.error(
        "connect_gmail failed:",
        err.message,
        err.cause?.message || "",
      );
      try {
        await ctx.reply(
          "Couldn't start the gmail connection, try again in a bit",
        );
      } catch {
        // give up
      }
    }
  });

}
