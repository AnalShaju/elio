import { tavily } from "@tavily/core";
import dotenv from "dotenv";
import { getChatReplyWithSearch } from "./llmReplies.js";

dotenv.config();

const API_KEY = process.env.TAVILY_API_KEY;

if (!API_KEY) {
  throw new Error("Missing TAVILY_API_KEY in .env");
}

const client = tavily({ apiKey: API_KEY });

const SEARCH_TOPIC =
  /\b(weather|forecast|temperature|rain|raining|snow|humidity|news|score|scores|match|price|prices|stock)\b/i;

export function findSearchRequestInHistory(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== "user") continue;
    const text = history[i].content;
    if (SEARCH_TOPIC.test(text)) return text;
  }
  return null;
}

export function assistantAskedForSearchLocation(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role !== "assistant") continue;

    const text = msg.content;
    const askedPlace = /\b(which city|what city|where|which place|your city)\b/i.test(
      text,
    );
    if (!askedPlace) return false;

    if (SEARCH_TOPIC.test(text)) return true;

    return Boolean(findSearchRequestInHistory(history.slice(0, i)));
  }
  return false;
}

export function buildSearchQuery(place, originalRequest) {
  const placeName = String(place || "").trim();
  const req = String(originalRequest || "").trim();
  const timeHint = req.match(
    /\b(tomorrow|today|tonight|this week|next week)\b/i,
  )?.[0];

  if (/\b(weather|forecast|temperature|rain|raining)\b/i.test(req)) {
    return `weather forecast ${placeName}${timeHint ? ` ${timeHint}` : ""}`.trim();
  }

  return `${req} ${placeName}`.trim();
}

export function searchQueryNeedsLocation(query) {
  const q = String(query || "").trim();
  if (!/\b(weather|forecast|temperature|rain|raining)\b/i.test(q)) return false;
  if (/\b(in|at|for)\s+[A-Za-z]{3,}/i.test(q)) return false;
  return q.split(/\s+/).length <= 5;
}

function formatSearchResults(results) {
  if (!results || results.length === 0) {
    return "No results found.";
  }

  return results
    .map((item, index) => {
      const parts = [`${index + 1}. ${item.title}`, item.content];
      if (item.publishedDate || item.published_date) {
        parts.push(`Published: ${item.publishedDate || item.published_date}`);
      }
      if (item.url) parts.push(`Source: ${item.url}`);
      return parts.join("\n");
    })
    .join("\n\n");
}

function enrichSearchQuery(query) {
  const q = String(query || "").trim();
  if (!q) return q;

  // Anchor relative words ("yesterday", "today") to a real calendar date so
  // the search engine and the LLM don't invent a mismatched game/day.
  const today = new Date();
  const yday = new Date(today);
  yday.setDate(today.getDate() - 1);
  const fmt = (d) =>
    d.toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });

  let enriched = q;
  if (/\byesterday\b/i.test(enriched)) {
    enriched = enriched.replace(/\byesterday\b/gi, `yesterday (${fmt(yday)})`);
  }
  if (/\btoday\b/i.test(enriched)) {
    enriched = enriched.replace(/\btoday\b/gi, `today (${fmt(today)})`);
  }

  return enriched;
}

async function searchWeb(query) {
  const enriched = enrichSearchQuery(query);
  const isNewsOrSports =
    /\b(fifa|match|score|scores|won|winner|news|world cup|football|soccer|cricket|nba|nfl)\b/i.test(
      enriched,
    );

  const response = await client.search(enriched, {
    maxResults: 5,
    searchDepth: "basic",
    ...(isNewsOrSports ? { topic: "news" } : {}),
  });

  return formatSearchResults(response.results);
}

export async function replyWithSearch(
  userMessage,
  history = [],
  memories = [],
  query,
  conversationSummary = null,
  userName = null,
  trackingId = null,
) {
  const searchResults = await searchWeb(query);
  return getChatReplyWithSearch(
    userMessage,
    history,
    memories,
    searchResults,
    conversationSummary,
    userName,
    trackingId,
  );
}

export function looksLikePlaceAnswer(text) {
  const t = String(text || "").trim();
  if (t.length < 2 || t.length > 50) return false;
  if (/[?]/.test(t)) return false;
  if (/^d+$/.test(t)) return false;
  if (/(when|what|why|how|who|where)/i.test(t)) return false;
  return true;
}
