/**
 * Execute a planned workflow: one tool per step, pass results forward, stop on failure.
 */

import { composio } from "../../integrations/composio.js";
import {
  isAuthFailureMessage,
  listActiveConnectedAccount,
} from "../../integrations/connectedAccounts.js";
import { pauseForConfirmation, requiresConfirmation } from "../actionConfirm.js";
import { NeedsConnectError } from "../errors.js";
import { getLLMProvider } from "../../llm/index.js";
import {
  createTask,
  markStepCompleted,
  markStepFailed,
  markStepRunning,
  completeTask,
  cancelTask,
} from "../taskManager.js";
import { defaultToolRegistry, toolExecutor } from "../../tools/index.js";
import { buildSystemPrompt } from "../contextBuilder.js";

function integrationForTool(name) {
  const n = String(name || "");
  if (n.startsWith("GOOGLECALENDAR_")) return "calendar";
  if (n.startsWith("GOOGLETASKS_")) return "tasks";
  if (n.startsWith("GOOGLEDOCS_")) return "docs";
  if (n.startsWith("GOOGLEDRIVE_")) return "drive";
  if (n.startsWith("GITHUB_")) return "github";
  if (n.startsWith("GMAIL_")) return "gmail";
  return null;
}

function needsConnectType(integration) {
  if (integration === "drive") return "gdrive_needs_connect";
  return `${integration}_needs_connect`;
}

function toOpenAITool(tool) {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description || tool.name,
      parameters: tool.inputSchema || { type: "object", properties: {} },
    },
  };
}

function parseToolArguments(toolCall) {
  const raw = toolCall?.function?.arguments;
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function compactArtifact(data, max = 3500) {
  try {
    const s = JSON.stringify(data);
    if (s.length <= max) return s;
    return `${s.slice(0, max)}…(truncated)`;
  } catch {
    return String(data).slice(0, max);
  }
}

async function hydrateToolSchema(toolName, composioUserId) {
  const tool = defaultToolRegistry.get(toolName);
  if (!tool) return null;
  if (tool.description && tool.inputSchema?.properties) {
    return toOpenAITool(tool);
  }
  if (!composio || !composioUserId || toolName === "web_search") {
    return toOpenAITool(tool);
  }
  try {
    const fetched = await composio.tools.get(String(composioUserId), {
      tools: [toolName],
    });
    const arr = Array.isArray(fetched) ? fetched : [];
    defaultToolRegistry.hydrateFromOpenAITools(arr);
  } catch (err) {
    console.error("workflow hydrate failed:", toolName, err.message);
  }
  return toOpenAITool(defaultToolRegistry.get(toolName) || tool);
}

async function chooseArgsAndCall({
  llm,
  step,
  userMessage,
  artifacts,
  openaiTool,
  context,
}) {
  const prior = artifacts.length
    ? artifacts
        .map(
          (a, i) =>
            `Step ${i + 1} (${a.tool || "note"}): ${a.purpose}\nResult: ${a.compact}`,
        )
        .join("\n\n")
    : "(none yet)";

  const system = `You are executing one step of a multi-tool workflow for Elio.
Call the provided function tool with the best arguments for this step.
Use prior step results when needed (owner/repo, google doc/file id, text, dates, etc.).
Do not invent ids that were not in prior results or the user message.
If a required value is missing, still call the tool with the best partial args you can.`;

  const user = `Original user ask: ${userMessage}

This step purpose: ${step.purpose}
Tool to call: ${step.tool}

Prior results:
${prior}

Timezone: ${context?.timezone || "unknown"}`;

  const response = await llm.chat({
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    maxTokens: 500,
    temperature: 0.2,
    timeoutMs: llm.defaultTimeoutMs,
    jsonMode: false,
    tools: [openaiTool],
    toolChoice: {
      type: "function",
      function: { name: step.tool },
    },
  });

  const call = (response.toolCalls || [])[0];
  if (!call) {
    throw new Error(`workflow step could not choose args for ${step.tool}`);
  }
  return parseToolArguments(call);
}

async function synthesizeReply({
  llm,
  userMessage,
  goal,
  artifacts,
  context,
  failedStep = null,
}) {
  let system =
    "You are Elio, a developer assistant in Telegram. Write one short plain-text reply. No markdown, no **bold**, no bullets. ";
  system +=
    failedStep
      ? "A workflow step failed — explain simply what worked and what blocked the rest. Suggest the next fix in one line."
      : "Combine the workflow results into a helpful answer for the original ask.";
  system = buildSystemPrompt(system, context);

  const body = artifacts
    .map(
      (a, i) =>
        `${i + 1}. ${a.purpose} [${a.tool || "synthesize"}] ${a.ok ? "ok" : "failed"}\n${a.compact}`,
    )
    .join("\n\n");

  const user = `Goal: ${goal}
User ask: ${userMessage}
${failedStep ? `Failed step: ${failedStep.purpose} (${failedStep.error})` : ""}

Step results:
${body || "(no results)"}`;

  const response = await llm.chat({
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    maxTokens: 450,
    temperature: 0.4,
    timeoutMs: llm.defaultTimeoutMs,
    jsonMode: false,
    tools: null,
    toolChoice: "none",
  });

  return String(response.content || "")
    .trim()
    .replace(/\*\*/g, "");
}

/**
 * @returns {Promise<{ reply: string } | { needsConnect: object }>}
 */
export async function executeWorkflow({
  plan,
  userMessage,
  context = {},
  composioUserId = null,
  trackingId = null,
} = {}) {
  const llm = getLLMProvider();
  const integrations = context.connectedIntegrations || context.integrations || {};
  const artifacts = [];

  createTask({
    userId: composioUserId || trackingId,
    chatId: trackingId,
    goal: plan.goal,
    steps: plan.steps.map((s) => s.tool || s.purpose),
    force: true,
  });

  for (const step of plan.steps) {
    const stepKey = step.tool || step.purpose;

    // Pure synthesize step — handled after the loop.
    if (!step.tool) {
      markStepCompleted(composioUserId || trackingId, stepKey, "synthesize");
      continue;
    }

    markStepRunning(composioUserId || trackingId, stepKey);

    const integration = integrationForTool(step.tool);
    if (integration && integrations && integrations[integration] === false) {
      markStepFailed(composioUserId || trackingId, stepKey, "needs_connect");
      cancelTask(composioUserId || trackingId);
      const connectType =
        step.tool === "GOOGLEDRIVE_TRASH_FILE"
          ? "drive_needs_connect"
          : needsConnectType(integration);
      return {
        needsConnect: {
          type: connectType,
          pendingMessage: userMessage,
        },
      };
    }

    try {
      const openaiTool = await hydrateToolSchema(step.tool, composioUserId);
      if (!openaiTool) {
        throw new Error(`unknown tool ${step.tool}`);
      }

      const args = await chooseArgsAndCall({
        llm,
        step,
        userMessage,
        artifacts,
        openaiTool,
        context,
      });

      // Mutating steps pause for Yes / Edit / Cancel after prior read steps.
      if (requiresConfirmation(step.tool) && composioUserId) {
        const paused = pauseForConfirmation({
          userId: composioUserId,
          toolName: step.tool,
          args,
          userMessage,
          integration,
        });
        if (paused?.reply) {
          markStepCompleted(composioUserId || trackingId, stepKey, {
            awaiting_confirm: true,
          });
          // If earlier read steps produced useful context, prepend a short note.
          if (artifacts.length) {
            const prior = await synthesizeReply({
              llm,
              userMessage,
              goal: plan.goal,
              artifacts,
              context,
            });
            const priorText = String(prior || "").trim();
            if (priorText && priorText.length < 400) {
              return {
                reply: `${priorText}\n\n${paused.reply}`,
                awaitingConfirmation: true,
              };
            }
          }
          return paused;
        }
      }

      let connectedAccountId = null;
      if (integration && composioUserId) {
        const account = await listActiveConnectedAccount(
          composioUserId,
          integration,
        );
        connectedAccountId = account?.id || null;
      }

      const data = await toolExecutor.execute(step.tool, args, {
        userId: composioUserId,
        connectedAccountId,
        timezone: context.timezone || null,
      });

      const compact = compactArtifact(data);
      artifacts.push({
        purpose: step.purpose,
        tool: step.tool,
        ok: true,
        compact,
      });
      markStepCompleted(composioUserId || trackingId, stepKey, {
        ok: true,
      });
    } catch (err) {
      if (err instanceof NeedsConnectError) {
        cancelTask(composioUserId || trackingId);
        return { needsConnect: err.toDecision() };
      }
      const msg = String(err?.message || err);
      if (integration && isAuthFailureMessage(msg)) {
        markStepFailed(composioUserId || trackingId, stepKey, msg);
        cancelTask(composioUserId || trackingId);
        return {
          needsConnect: {
            type: needsConnectType(integration),
            pendingMessage: userMessage,
          },
        };
      }

      markStepFailed(composioUserId || trackingId, stepKey, msg);
      artifacts.push({
        purpose: step.purpose,
        tool: step.tool,
        ok: false,
        compact: msg.slice(0, 500),
      });

      const reply = await synthesizeReply({
        llm,
        userMessage,
        goal: plan.goal,
        artifacts,
        context,
        failedStep: { purpose: step.purpose, error: msg },
      });
      cancelTask(composioUserId || trackingId);
      return {
        reply:
          reply ||
          `couldn't finish that — failed while: ${step.purpose}. try again?`,
      };
    }
  }

  const reply = await synthesizeReply({
    llm,
    userMessage,
    goal: plan.goal,
    artifacts,
    context,
  });
  completeTask(composioUserId || trackingId);
  return {
    reply:
      reply ||
      "finished the steps, but I'm short on words — ask me to expand any part?",
  };
}
