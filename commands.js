export function getHelpMessage() {
  return [
    "hey! here's what i can do 👇",
    "",
    "💬 chat — talk to me about anything",
    "⏰ reminders — i'll ping you at the right time",
    "✅ todos — add, list, complete, and manage tasks",
    "🔍 web search — ask about news, weather, live info",
    "🧠 memory — i remember useful things about you over time",
    "",
    "try saying:",
    "• remind me at 7 pm to call mom",
    "• add milk to my todo",
    "• show my todos",
    "• what's the latest ai news?",
    "• hey, how are you?",
    "",
    "type /about to learn more about me 😊",
  ].join("\n");
}

export function getAboutMessage() {
  return [
    "i'm elio 👋",
    "",
    "your personal AI companion — right here in telegram.",
    "not just a chatbot. i actually help you get things done.",
    "",
    "what makes me different:",
    "• i remember you across conversations",
    "• i set reminders in your timezone",
    "• i manage your todo list",
    "• i search the web when you need fresh info",
    "• i talk like a friend, not a robot",
    "",
    "🚧 i'm currently in beta — things will keep getting better!",
    "",
    "type /help anytime to see what i can do",
  ].join("\n");
}

export async function registerBotMenu(bot) {
  await bot.telegram.setMyCommands([
    { command: "help", description: "See what Elio can do" },
    { command: "about", description: "Learn about Elio" },
  ]);
}

export function registerCommands(bot, sendReply) {
  bot.command("help", async (ctx) => {
    try {
      await sendReply(ctx, getHelpMessage(), "/help");
    } catch (err) {
      console.error("Error:", err.message);
    }
  });

  bot.command("about", async (ctx) => {
    try {
      await sendReply(ctx, getAboutMessage(), "/about");
    } catch (err) {
      console.error("Error:", err.message);
    }
  });
}
