import { executeComposioSlug } from "../composioExecute.js";

function isValidIanaTimezone(tz) {
  if (!tz || typeof tz !== "string") return false;
  try {
    Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/** Local YYYY-MM-DD in the user's timezone. */
function localDateYmd(timezone, offsetDays = 0) {
  const tz = isValidIanaTimezone(timezone) ? timezone : "Asia/Kolkata";
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const y = Number(parts.find((p) => p.type === "year")?.value);
  const m = Number(parts.find((p) => p.type === "month")?.value);
  const d = Number(parts.find((p) => p.type === "day")?.value);
  const utc = new Date(Date.UTC(y, m - 1, d + offsetDays));
  const yyyy = utc.getUTCFullYear();
  const mm = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(utc.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Google Tasks `due` is an RFC3339 timestamp; UI shows the date part.
 * Map aliases + relative words onto a real due value.
 */
function normalizeTasksDue(args, timezone) {
  const out = { ...(args && typeof args === "object" ? args : {}) };
  let due = out.due || out.due_date || out.dueDate || out.deadline || null;
  if (due == null || due === "") return out;

  const raw = String(due).trim();
  const lower = raw.toLowerCase();
  let ymd = null;

  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    ymd = raw.slice(0, 10);
  } else if (/\b(tonight|today|this evening)\b/i.test(lower)) {
    ymd = localDateYmd(timezone, 0);
  } else if (/\btomorrow\b/i.test(lower)) {
    ymd = localDateYmd(timezone, 1);
  }

  if (ymd) {
    // Google Tasks treats due as date-only (midnight UTC of that date).
    out.due = `${ymd}T00:00:00.000Z`;
    delete out.due_date;
    delete out.dueDate;
    delete out.deadline;
  }

  return out;
}

function normalizeTasksToolArguments(slug, args, timezone) {
  let out = { ...(args && typeof args === "object" ? args : {}) };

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

  if (/INSERT_TASK|PATCH_TASK/i.test(String(slug || ""))) {
    out = normalizeTasksDue(out, timezone);
    // Common alias from models.
    if (!out.title && out.name) out.title = out.name;
  }

  return out;
}

function extractTaskId(data) {
  if (!data || typeof data !== "object") return null;
  return (
    data.id ||
    data.task?.id ||
    data.task_id ||
    data.taskId ||
    data.response_data?.id ||
    data.response_data?.task?.id ||
    data.response?.id ||
    data.response?.task?.id ||
    data.data?.id ||
    null
  );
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
      const normalized = normalizeTasksToolArguments(
        slug,
        args,
        context.timezone,
      );

      if (
        /DELETE_TASK|PATCH_TASK/i.test(slug) &&
        !normalized.task_id &&
        !normalized.taskId
      ) {
        throw new Error("tasks mutate missing task_id — list tasks first");
      }

      if (/INSERT_TASK/i.test(slug) && !String(normalized.title || "").trim()) {
        throw new Error("tasks insert missing title");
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
        const taskId = extractTaskId(data);
        if (!taskId) {
          console.error(
            "Tasks mutate returned no task id:",
            JSON.stringify(data).slice(0, 500),
          );
          throw new Error("tasks tool returned no task confirmation");
        }

        if (/INSERT_TASK/i.test(slug)) {
          const listId =
            normalized.tasklist_id || normalized.tasklistId || "@default";
          return {
            ok: true,
            id: taskId,
            title: data.title || normalized.title || null,
            due: data.due || normalized.due || null,
            status: data.status || "needsAction",
            tasklist_id: listId,
            where_to_look:
              listId === "@default"
                ? "Google Tasks app → default list (usually My Tasks). Pull to refresh if needed."
                : `Google Tasks list id ${listId}`,
            note: "Task was created in Google Tasks. Confirm only this title/due to the user.",
          };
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
