import { tavily } from "@tavily/core";
import dotenv from "dotenv";

dotenv.config();

const API_KEY = process.env.TAVILY_API_KEY;
const client = API_KEY ? tavily({ apiKey: API_KEY }) : null;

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
  if (!client) {
    throw new Error("Missing TAVILY_API_KEY in .env");
  }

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

/** @type {import("../types.js").Tool} */
export const webSearchTool = {
  name: "web_search",
  description: "Search the web for current information",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query" },
    },
  },
  async execute(args) {
    const query = args?.query || args?.q || "";
    const results = await searchWeb(query);
    return { results };
  },
};

/** @type {import("../types.js").Tool[]} */
export const searchTools = [webSearchTool];

/**
 * @param {import("../registry.js").ToolRegistry} registry
 */
export function registerSearchTools(registry) {
  registry.registerAll(searchTools);
  return registry;
}
