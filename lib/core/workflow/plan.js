/**
 * Ask the LLM for a short ordered tool plan (JSON only).
 */

import { getLLMProvider } from "../../llm/index.js";
import { ALL_TOOL_SLUGS, defaultToolRegistry } from "../../tools/index.js";
import { domainsInMessage } from "./detect.js";

const MAX_STEPS = 5;

const DOMAIN_TOOL_PREFIX = {
  github: "GITHUB_",
  docs: "GOOGLEDOCS_",
  drive: "GOOGLEDRIVE_",
  calendar: "GOOGLECALENDAR_",
  tasks: "GOOGLETASKS_",
  gmail: "GMAIL_",
  search: "web_search",
};

function candidateToolNames(userMessage) {
  const domains = domainsInMessage(userMessage);
  const names = new Set(["web_search"]);
  for (const d of domains) {
    const prefix = DOMAIN_TOOL_PREFIX[d];
    if (!prefix) continue;
    if (prefix === "web_search") {
      names.add("web_search");
      continue;
    }
    for (const slug of ALL_TOOL_SLUGS) {
      if (String(slug).startsWith(prefix)) names.add(slug);
    }
    // Docs delete is a Drive trash action — keep it available on docs workflows.
    if (d === "docs") names.add("GOOGLEDRIVE_TRASH_FILE");
  }
  // If detection was soft, still offer a small cross-domain set.
  if (names.size <= 1) {
    for (const slug of ALL_TOOL_SLUGS) names.add(slug);
  }
  return [...names].filter((n) => defaultToolRegistry.get(n));
}

function toolCatalogLines(toolNames) {
  return toolNames
    .slice(0, 60)
    .map((name) => {
      const t = defaultToolRegistry.get(name);
      const desc = String(t?.description || "").slice(0, 90);
      return desc ? `- ${name}: ${desc}` : `- ${name}`;
    })
    .join("\n");
}

function extractJsonObject(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // try fenced / embedded object
  }
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      return JSON.parse(fence[1].trim());
    } catch {
      // continue
    }
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * @returns {Promise<{ goal: string, steps: Array<{ id: string, purpose: string, tool: string|null }> }|null>}
 */
export async function planWorkflow({ userMessage, context = {} } = {}) {
  const llm = getLLMProvider();
  if (!llm.isConfigured()) return null;

  const tools = candidateToolNames(userMessage);
  const catalog = toolCatalogLines(tools);
  const integrations = context.connectedIntegrations || context.integrations || {};
  const linked = Object.entries(integrations)
    .filter(([, v]) => v)
    .map(([k]) => k)
    .join(", ");

  const system = `You are Elio's workflow planner. Output ONLY valid JSON (no markdown) with this shape:
{"goal":"short goal","steps":[{"id":"1","purpose":"what this step achieves","tool":"EXACT_TOOL_NAME_OR_null"}]}

Rules:
- 2 to ${MAX_STEPS} steps, ordered.
- Each tool must be copied EXACTLY from the catalog (or null for a final synthesize-only step).
- Prefer the fewest tools that complete the user ask.
- Do not invent tools.
- Last step may use tool null to mean "compose the final answer from prior results".
- If a needed integration looks disconnected, still plan the tools — the runtime will ask the user to connect.`;

  const user = `User ask: ${userMessage}

Connected integrations: ${linked || "unknown"}.

Tool catalog:
${catalog}`;

  try {
    const response = await llm.chat({
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      maxTokens: 500,
      temperature: 0.2,
      timeoutMs: llm.defaultTimeoutMs,
      jsonMode: true,
      tools: null,
      toolChoice: "none",
    });

    const parsed = extractJsonObject(response.content);
    if (!parsed || !Array.isArray(parsed.steps)) return null;

    const allowed = new Set(tools);
    const steps = parsed.steps
      .slice(0, MAX_STEPS)
      .map((s, i) => {
        const purpose = String(s?.purpose || s?.goal || "").trim();
        let tool = s?.tool == null || s?.tool === "null" ? null : String(s.tool).trim();
        if (tool && !allowed.has(tool) && !defaultToolRegistry.get(tool)) {
          tool = null;
        }
        if (!purpose && !tool) return null;
        return {
          id: String(s?.id || i + 1),
          purpose: purpose || (tool ? `Run ${tool}` : "Summarize results"),
          tool,
        };
      })
      .filter(Boolean);

    if (steps.filter((s) => s.tool).length < 2 && steps.length < 2) {
      return null;
    }

    return {
      goal: String(parsed.goal || userMessage).trim().slice(0, 240),
      steps,
    };
  } catch (err) {
    console.error("workflow plan failed:", err.message);
    return null;
  }
}
