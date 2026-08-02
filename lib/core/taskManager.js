/**
 * Lightweight optional Task Manager — NOT a workflow engine.
 *
 * Tracks active multi-step work (pending / completed steps) and can resume
 * after an interrupt. Planner and chat paths work without it.
 *
 * Flag: TASK_MANAGER=true|1 enables create/update from optional call sites.
 * Default off → mutators no-op, getters return null/[]; production unchanged.
 *
 * Storage: in-process Map (same durability as lib/session.js). No DB schema.
 */

const TASK_TTL_MS = 30 * 60 * 1000;
const MAX_STEPS = 12;

/** @type {Map<string, object>} userId → task */
const tasksByUser = new Map();

export function isTaskManagerEnabled() {
  const v = String(process.env.TASK_MANAGER || "")
    .trim()
    .toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function uid(userId) {
  return String(userId || "").trim();
}

function now() {
  return Date.now();
}

function newId(prefix) {
  return `${prefix}_${now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function pruneExpired(userId) {
  const id = uid(userId);
  if (!id) return null;
  const task = tasksByUser.get(id);
  if (!task) return null;
  if (now() - task.updatedAt > TASK_TTL_MS) {
    tasksByUser.delete(id);
    return null;
  }
  return task;
}

function cloneTask(task) {
  if (!task) return null;
  return {
    ...task,
    steps: (task.steps || []).map((s) => ({ ...s })),
  };
}

/**
 * Snapshot helpers — safe to call anytime (no flag required for reads of
 * existing state; returns null when none / expired).
 */
export function getActiveTask(userId) {
  const task = pruneExpired(userId);
  if (!task || task.status !== "active") return null;
  return cloneTask(task);
}

export function getTask(userId) {
  return cloneTask(pruneExpired(userId));
}

export function getPendingSteps(userId) {
  const task = getActiveTask(userId);
  if (!task) return [];
  return task.steps.filter(
    (s) => s.status === "pending" || s.status === "running",
  );
}

export function getCompletedSteps(userId) {
  const task = getTask(userId);
  if (!task) return [];
  return task.steps.filter((s) => s.status === "completed");
}

/**
 * Resume interrupted work: active task + still-pending steps.
 * Planner/callers may ignore the result entirely.
 */
export function resumeTask(userId) {
  const task = getActiveTask(userId);
  if (!task) return null;
  const pending = task.steps.filter(
    (s) => s.status === "pending" || s.status === "running",
  );
  if (pending.length === 0) return null;
  return { task, pendingSteps: pending };
}

/** Optional one-line hint for debugging / future context — never injected into prompts by default. */
export function describeActiveTask(userId) {
  const task = getActiveTask(userId);
  if (!task) return null;
  const pending = task.steps.filter(
    (s) => s.status === "pending" || s.status === "running",
  );
  const done = task.steps.filter((s) => s.status === "completed");
  return {
    goal: task.goal,
    pending: pending.map((s) => s.name),
    completed: done.map((s) => s.name),
    status: task.status,
  };
}

/**
 * Create or replace the active task for a user.
 * No-op when TASK_MANAGER is off (returns null).
 *
 * @param {object} opts
 * @param {string|number} opts.userId
 * @param {string|number} [opts.chatId]
 * @param {string} opts.goal
 * @param {Array<{ name: string, meta?: object }|string>} [opts.steps]
 */
export function createTask({
  userId,
  chatId = null,
  goal,
  steps = [],
  force = false,
} = {}) {
  // Workflows may force-create even when TASK_MANAGER env flag is off.
  if (!force && !isTaskManagerEnabled()) return null;

  const id = uid(userId);
  const goalText = String(goal || "").trim();
  if (!id || !goalText) return null;

  const normalizedSteps = (Array.isArray(steps) ? steps : [])
    .slice(0, MAX_STEPS)
    .map((step) => {
      if (typeof step === "string") {
        return {
          id: newId("step"),
          name: step.trim(),
          status: "pending",
          result: null,
          meta: {},
          startedAt: null,
          completedAt: null,
        };
      }
      const name = String(step?.name || "").trim();
      if (!name) return null;
      return {
        id: newId("step"),
        name,
        status: "pending",
        result: null,
        meta: step?.meta && typeof step.meta === "object" ? { ...step.meta } : {},
        startedAt: null,
        completedAt: null,
      };
    })
    .filter(Boolean);

  const task = {
    id: newId("task"),
    userId: id,
    chatId: chatId != null ? String(chatId) : null,
    goal: goalText,
    status: "active",
    steps: normalizedSteps,
    createdAt: now(),
    updatedAt: now(),
  };

  tasksByUser.set(id, task);
  return cloneTask(task);
}

/**
 * Append a pending step to the active task. No-op if disabled / no active task.
 */
export function addStep(userId, stepName, meta = {}) {
  if (!isTaskManagerEnabled()) return null;
  const task = pruneExpired(userId);
  if (!task || task.status !== "active") return null;

  const name = String(stepName || "").trim();
  if (!name) return null;
  if (task.steps.length >= MAX_STEPS) return cloneTask(task);

  task.steps.push({
    id: newId("step"),
    name,
    status: "pending",
    result: null,
    meta: meta && typeof meta === "object" ? { ...meta } : {},
    startedAt: null,
    completedAt: null,
  });
  task.updatedAt = now();
  return cloneTask(task);
}

function updateStep(userId, stepNameOrId, patch) {
  // Allow updates for any live task (including workflow force-created ones).
  const task = pruneExpired(userId);
  if (!task || task.status !== "active") return null;

  const key = String(stepNameOrId || "").trim();
  const step =
    task.steps.find((s) => s.id === key) ||
    task.steps.find((s) => s.name === key);
  if (!step) return null;

  Object.assign(step, patch);
  task.updatedAt = now();
  return cloneTask(task);
}

export function markStepRunning(userId, stepNameOrId) {
  return updateStep(userId, stepNameOrId, {
    status: "running",
    startedAt: now(),
  });
}

export function markStepCompleted(userId, stepNameOrId, result = null) {
  const task = updateStep(userId, stepNameOrId, {
    status: "completed",
    completedAt: now(),
    result:
      result == null
        ? null
        : typeof result === "string"
          ? result.slice(0, 500)
          : result,
  });
  if (!task) return null;

  // Auto-complete task when every step is done.
  const live = pruneExpired(userId);
  if (
    live &&
    live.steps.length > 0 &&
    live.steps.every((s) => s.status === "completed")
  ) {
    live.status = "completed";
    live.updatedAt = now();
    return cloneTask(live);
  }
  return task;
}

export function markStepFailed(userId, stepNameOrId, result = null) {
  return updateStep(userId, stepNameOrId, {
    status: "failed",
    completedAt: now(),
    result:
      result == null
        ? null
        : typeof result === "string"
          ? result.slice(0, 500)
          : result,
  });
}

export function completeTask(userId) {
  const task = pruneExpired(userId);
  if (!task) return null;
  task.status = "completed";
  task.updatedAt = now();
  return cloneTask(task);
}

export function cancelTask(userId) {
  const task = pruneExpired(userId);
  if (!task) return null;
  task.status = "cancelled";
  task.updatedAt = now();
  return cloneTask(task);
}

export function clearTask(userId) {
  const id = uid(userId);
  if (!id) return;
  tasksByUser.delete(id);
}

/**
 * Optional bookkeeping for the iterative planner.
 * Creates/updates a task from domain tool names about to run.
 * Safe to call always — no-ops when flag off.
 *
 * @param {string|number} userId
 * @param {string} goal
 * @param {string[]} stepNames e.g. ['route_tasks','route_calendar']
 * @param {string|number|null} chatId
 */
export function syncPlannerSteps(userId, goal, stepNames = [], chatId = null) {
  if (!isTaskManagerEnabled()) return null;
  const names = (stepNames || [])
    .map((n) => String(n || "").trim())
    .filter(Boolean);
  if (names.length === 0) return getActiveTask(userId);

  let task = getActiveTask(userId);
  if (!task || task.goal !== String(goal || "").trim()) {
    task = createTask({ userId, chatId, goal, steps: names });
    return task;
  }

  for (const name of names) {
    const exists = task.steps.some(
      (s) => s.name === name && (s.status === "pending" || s.status === "running"),
    );
    if (!exists && !task.steps.some((s) => s.name === name && s.status === "completed")) {
      addStep(userId, name);
    }
  }
  return getActiveTask(userId);
}

/** @internal test helper */
export function _resetTaskManagerForTests() {
  tasksByUser.clear();
}
