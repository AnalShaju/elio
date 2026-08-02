/**
 * Workflow entry — multi-tool asks that need ordered steps across integrations.
 *
 * Simple path: detect → plan → execute → one natural reply.
 * Single-tool chat stays on the normal Planner.
 */

import { looksLikeWorkflow } from "./detect.js";
import { planWorkflow } from "./plan.js";
import { executeWorkflow } from "./execute.js";

export { looksLikeWorkflow } from "./detect.js";
export { planWorkflow } from "./plan.js";
export { executeWorkflow } from "./execute.js";

/**
 * @returns {Promise<null | { reply: string } | { needsConnect: object }>}
 *   null → caller should use the normal planner
 */
export async function runWorkflowIfNeeded({
  userMessage,
  context = {},
  history = [],
  composioUserId = null,
  trackingId = null,
} = {}) {
  if (!looksLikeWorkflow(userMessage)) return null;

  console.log("Workflow: detected multi-step ask");
  const plan = await planWorkflow({ userMessage, context, history });
  if (!plan?.steps?.length) {
    console.log("Workflow: plan empty — falling back to planner");
    return null;
  }

  const toolSteps = plan.steps.filter((s) => s.tool);
  if (toolSteps.length < 2) {
    console.log("Workflow: fewer than 2 tool steps — falling back to planner");
    return null;
  }

  console.log(
    "Workflow: running",
    plan.steps.map((s) => s.tool || "synthesize").join(" → "),
  );

  return executeWorkflow({
    plan,
    userMessage,
    context,
    composioUserId,
    trackingId,
  });
}
