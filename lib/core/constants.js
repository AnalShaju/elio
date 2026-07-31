// Short-term conversation window — raw messages sent to the LLM.
// Older turns live in users.conversation_summary instead of the prompt.
export const SHORT_TERM_LIMIT = 6;

// Only fold messages into the summary when this many sit outside the window.
// Avoids an LLM summarize call on nearly every turn after the window shrinks.
export const SUMMARY_ROLL_BATCH = 20;

// Soft cap for stored conversation summaries (approx. words).
export const SUMMARY_MAX_WORDS = 450;
