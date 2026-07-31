import { NeedsConnectError } from "../core/errors.js";

/**
 * Thin dispatcher: name + args → registry tool → execute().
 * No domain / business logic — only lookup and call.
 */
export class ToolExecutor {
  /**
   * @param {import("./registry.js").ToolRegistry} registry
   */
  constructor(registry) {
    if (!registry) throw new Error("ToolExecutor requires a ToolRegistry");
    this.registry = registry;
  }

  /**
   * @param {string} name
   * @param {object} args
   * @param {object} [context] - passed through to tool.execute (userId, connectedAccountId, …)
   */
  async execute(name, args = {}, context = {}) {
    const tool = this.registry.get(name);
    if (!tool) {
      throw new Error(`Unknown tool: ${name}`);
    }

    const safeArgs = args && typeof args === "object" ? args : {};

    try {
      return await tool.execute(safeArgs, context);
    } catch (err) {
      if (err instanceof NeedsConnectError) throw err;
      throw err;
    }
  }
}
