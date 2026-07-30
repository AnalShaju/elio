import { executeComposioSlug } from "../composioExecute.js";

function normalizeTasksToolArguments(slug, args) {
  const out = { ...(args && typeof args === "object" ? args : {}) };

  // Composio schemas mix snake_case and camelCase across tools.
  const listId =
    out.tasklist_id || out.tasklistId || out.taskListId || out.task_list_id;
  if (listId) {
    out.tasklist_id = listId;
    out.tasklistId = listId;
    out.taskListId = listId;
  }

  const taskId = out.task_id || out.taskId || out.id;
  if (taskId && /DELETE_TASK|PATCH_TASK|GET_TASK/i.test(String(slug || ""))) {
    out.task_id = taskId;
    out.taskId = taskId;
  }

  if (/INSERT_TASK|PATCH_TASK|DELETE_TASK|LIST_TASKS|GET_TASK/i.test(String(slug || ""))) {
    if (!out.tasklist_id && !out.tasklistId && !out.taskListId) {
      out.tasklist_id = "@default";
      out.tasklistId = "@default";
      out.taskListId = "@default";
    }
  }

  return out;
}

function compactTasksToolData(slug, data) {
  if (!/LIST_TASK|LIST_ALL_TASKS/i.test(String(slug || ""))) return data;

  const items =
    (Array.isArray(data) && data) ||
    data?.items ||
    data?.tasks ||
    data?.data?.items ||
    data?.response_data?.items ||
    data?.details ||
    [];

  if (!Array.isArray(items) || items.length === 0) {
    return { count: 0, tasks: [], note: "No tasks found." };
  }

  const tasks = items
    .filter((t) => t && typeof t === "object")
    .map((t) => ({
      id: t.id || t.task_id || t.taskId || null,
      title: t.title || null,
      status: t.status || null,
      due: t.due || null,
      tasklist_id:
        t.tasklist_id || t.tasklistId || t.taskListId || "@default",
    }))
    .filter((t) => t.id || t.title);

  return {
    count: tasks.length,
    tasks,
    note: "Use task id + tasklist_id for PATCH/DELETE. Do not invent ids.",
  };
}

/**
 * @param {string} slug
 * @returns {import("../types.js").Tool}
 */
export function makeTasksTool(slug) {
  return {
    name: slug,
    description: "",
    inputSchema: { type: "object", properties: {} },
    async execute(args, context = {}) {
      const normalized = normalizeTasksToolArguments(slug, args);

      if (
        /DELETE_TASK|PATCH_TASK/i.test(slug) &&
        !normalized.task_id &&
        !normalized.taskId
      ) {
        throw new Error("tasks mutate missing task_id — list tasks first");
      }

      const result = await executeComposioSlug(slug, normalized, {
        userId: context.userId,
        connectedAccountId: context.connectedAccountId,
      });

      if (result?.successful === false) {
        throw new Error(String(result?.error || "tasks tool failed"));
      }

      const data = result?.data ?? {};

      if (/INSERT_TASK|PATCH_TASK/i.test(slug)) {
        const taskId =
          data.id ||
          data.task?.id ||
          data.task_id ||
          data.taskId ||
          data.response_data?.id ||
          data.response_data?.task?.id ||
          data.response?.id ||
          data.response?.task?.id;
        if (!taskId) {
          console.error(
            "Tasks mutate returned no task id:",
            JSON.stringify(data).slice(0, 500),
          );
          throw new Error("tasks tool returned no task confirmation");
        }
      }

      // Google Tasks DELETE often returns an empty body — treat API success as enough.
      if (/DELETE_TASK/i.test(slug)) {
        return {
          deleted: true,
          task_id: normalized.task_id || normalized.taskId,
          tasklist_id:
            normalized.tasklist_id || normalized.tasklistId || "@default",
        };
      }

      return compactTasksToolData(slug, data);
    },
  };
}

/**
 * @param {string[]} slugs
 * @returns {import("../types.js").Tool[]}
 */
export function buildTasksTools(slugs) {
  return slugs.map(makeTasksTool);
}
