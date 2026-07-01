import { tavily } from "@tavily/core";
import dotenv from "dotenv";
import { getChatReply, getChatReplyWithSearch } from "./llm.js";

dotenv.config();

const API_KEY = process.env.TAVILY_API_KEY;

if (!API_KEY) {
  throw new Error("Missing TAVILY_API_KEY in .env");
}

const client = tavily({ apiKey: API_KEY });

function formatSearchResults(results) {
  if (!results || results.length === 0) {
    return "No results found.";
  }

  return results
    .map((item, index) => {
      const parts = [`${index + 1}. ${item.title}`, item.content];
      if (item.url) parts.push(`Source: ${item.url}`);
      return parts.join("\n");
    })
    .join("\n\n");
}

export async function searchWeb(query) {
  const response = await client.search(query, {
    maxResults: 5,
    searchDepth: "basic",
  });

  return formatSearchResults(response.results);
}

export async function replyWithSearch(
  userMessage,
  history = [],
  memories = [],
  query,
) {
  try {
    const searchResults = await searchWeb(query);
    return getChatReplyWithSearch(
      userMessage,
      history,
      memories,
      searchResults,
    );
  } catch (err) {
    console.error("Search error:", err.message);
    return getChatReply(userMessage, history, memories);
  }
}
