/**
 * @typedef {object} Tool
 * @property {string} name
 * @property {string} description
 * @property {object} inputSchema
 * @property {(args: object, context?: object) => Promise<unknown>} execute
 */

/**
 * In-memory map of Tool.name → Tool. No execution logic here.
 */
export class ToolRegistry {
  constructor() {
    /** @type {Map<string, Tool>} */
    this._tools = new Map();
  }

  /**
   * @param {Tool} tool
   */
  register(tool) {
    if (!tool?.name || typeof tool.execute !== "function") {
      throw new Error("ToolRegistry.register requires name and execute()");
    }
    this._tools.set(tool.name, {
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
      execute: tool.execute,
    });
    return this;
  }

  /**
   * Register many tools; later entries with the same name replace earlier ones.
   * @param {Tool[]} tools
   */
  registerAll(tools) {
    for (const tool of tools) this.register(tool);
    return this;
  }

  /**
   * @param {string} name
   * @returns {Tool|undefined}
   */
  get(name) {
    return this._tools.get(name);
  }

  has(name) {
    return this._tools.has(name);
  }

  /**
   * Optional: hydrate description / inputSchema from Composio OpenAI tool defs
   * without changing execute behavior.
   * @param {Array<{ type?: string, function?: { name?: string, description?: string, parameters?: object } }>} openaiTools
   */
  hydrateFromOpenAITools(openaiTools) {
    for (const item of openaiTools || []) {
      const fn = item?.function;
      const name = fn?.name;
      if (!name || !this._tools.has(name)) continue;
      const existing = this._tools.get(name);
      this._tools.set(name, {
        ...existing,
        description: fn.description ?? existing.description,
        inputSchema: fn.parameters ?? existing.inputSchema,
      });
    }
    return this;
  }

  list() {
    return [...this._tools.values()];
  }

  names() {
    return [...this._tools.keys()];
  }
}
