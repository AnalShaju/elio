import { createDefaultRegistry } from "./createDefaultRegistry.js";
import { ToolExecutor } from "./executor.js";
import { ToolRegistry } from "./registry.js";

export { ToolRegistry } from "./registry.js";
export { ToolExecutor } from "./executor.js";
export {
  createDefaultRegistry,
  ALL_TOOL_SLUGS,
  CALENDAR_TOOL_SLUGS,
  TASK_TOOL_SLUGS,
  DOCS_TOOL_SLUGS,
  GITHUB_TOOL_SLUGS,
  GMAIL_TOOL_SLUGS,
  DRIVE_TOOL_SLUGS,
} from "./createDefaultRegistry.js";

/** Process-wide default registry + executor (same tools as production today). */
export const defaultToolRegistry = createDefaultRegistry();
export const toolExecutor = new ToolExecutor(defaultToolRegistry);
