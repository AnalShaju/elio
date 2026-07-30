/**
 * @typedef {object} Tool
 * @property {string} name - Unique tool name / Composio slug
 * @property {string} description - Human-readable description for the model
 * @property {object} inputSchema - JSON Schema for tool arguments
 * @property {(args: object, context?: object) => Promise<unknown>} execute
 *   - args: tool call arguments
 *   - context: { userId, connectedAccountId, timezone, … }
 */

export {};
