import { summarizeConversation } from "../services/llmReplies.js";
import { SHORT_TERM_LIMIT, SUMMARY_ROLL_BATCH } from "./constants.js";
import {
  getConversationSummary,
  getMessageCount,
  getMessagesRange,
  getRecentMessages,
  updateConversationSummary,
} from "../services/supabase.js";

/**
 * Per request: summary (older context) + last SHORT_TERM_LIMIT messages.
 * Long-term Mem0 memories are loaded separately by ContextBuilder / MemoryManager.
 */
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

/**
 * Fold older messages into users.conversation_summary in batches.
 * Trigger only when enough messages have left the short-term window
 * (SUMMARY_ROLL_BATCH), so we do not summarize after every message.
 */
export async function maybeRollConversationSummary(chatId) {
  const total = await getMessageCount(chatId);
  const { summary: existingSummary, summarizedMessageCount } =
    await getConversationSummary(chatId);

  const unsummarizedOutsideWindow =
    total - SHORT_TERM_LIMIT - summarizedMessageCount;
  if (unsummarizedOutsideWindow < SUMMARY_ROLL_BATCH) return;

  // Cap one roll so a huge backlog does not create one giant summarize call.
  const batchSize = Math.min(unsummarizedOutsideWindow, SUMMARY_ROLL_BATCH * 2);
  const batch = await getMessagesRange(
    chatId,
    summarizedMessageCount,
    batchSize,
  );
  if (batch.length === 0) return;

  try {
    const summary = await summarizeConversation(existingSummary, batch, chatId);
    if (!summary) return;

    const newSummarizedCount = summarizedMessageCount + batch.length;
    await updateConversationSummary(chatId, summary, newSummarizedCount);
    console.log(
      "Conversation summary updated:",
      chatId,
      `(${newSummarizedCount}/${total} messages covered; +${batch.length} this roll)`,
    );
  } catch (err) {
    console.error("Conversation summary roll failed:", err.message);
  }
}
