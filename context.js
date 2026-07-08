import { summarizeConversation } from "./llm.js";
import { SHORT_TERM_LIMIT } from "./constants.js";
import {
  getConversationSummary,
  getMessageCount,
  getMessagesRange,
  getRecentMessages,
  updateConversationSummary,
} from "./supabase.js";

export async function loadConversationContext(chatId) {
  const [summaryState, recentMessages] = await Promise.all([
    getConversationSummary(chatId),
    getRecentMessages(chatId, SHORT_TERM_LIMIT),
  ]);

  return {
    summary: summaryState.summary,
    recentMessages,
  };
}

// Fold older messages into users.conversation_summary when they leave the 25-message window.
// Trigger: total messages > SHORT_TERM_LIMIT + summarized_message_count
export async function maybeRollConversationSummary(chatId) {
  const total = await getMessageCount(chatId);
  const { summary: existingSummary, summarizedMessageCount } =
    await getConversationSummary(chatId);

  const unsummarizedOutsideWindow =
    total - SHORT_TERM_LIMIT - summarizedMessageCount;
  if (unsummarizedOutsideWindow <= 0) return;

  const batch = await getMessagesRange(
    chatId,
    summarizedMessageCount,
    unsummarizedOutsideWindow,
  );
  if (batch.length === 0) return;

  try {
    const summary = await summarizeConversation(existingSummary, batch, chatId);
    if (!summary) return;

    const newSummarizedCount = total - SHORT_TERM_LIMIT;
    await updateConversationSummary(chatId, summary, newSummarizedCount);
    console.log(
      "Conversation summary updated:",
      chatId,
      `(${newSummarizedCount} messages summarized)`,
    );
  } catch (err) {
    console.error("Conversation summary roll failed:", err.message);
  }
}
