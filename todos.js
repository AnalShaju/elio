import {
  completeTodo,
  deleteTodo,
  getTodos,
  saveTodo,
  updateTodoTitle,
} from "./supabase.js";

function formatDueShort(dueAt) {
  return new Date(`${dueAt}T12:00:00+05:30`).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "Asia/Kolkata",
  });
}

function formatActiveLine(todo) {
  let line = `• ${todo.title}`;
  if (todo.due_at) line += ` (due ${formatDueShort(todo.due_at)})`;
  return line;
}

function formatTodoList(todos, filter = "active") {
  const active = todos.filter((t) => !t.completed);
  const completed = todos.filter((t) => t.completed);

  if (filter === "completed") {
    if (!completed.length) {
      return "you haven't completed any todos yet";
    }

    const lines = completed.map((t) => `✓ ${t.title}`);
    return `here's what you've finished:\n${lines.join("\n")}`;
  }

  if (filter === "all") {
    const parts = ["Active", ""];

    if (active.length) {
      parts.push(...active.map(formatActiveLine));
    } else {
      parts.push("(none)");
    }

    parts.push("", "Completed", "");

    if (completed.length) {
      parts.push(...completed.map((t) => `✓ ${t.title}`));
    } else {
      parts.push("(none)");
    }

    return parts.join("\n");
  }

  if (!active.length) {
    if (completed.length) {
      return "you've completed everything on your list — nice work! 🎉";
    }
    return "your todo list is empty — want to add something?";
  }

  const lines = active.map(formatActiveLine);
  return `here's your todo list:\n${lines.join("\n")}`;
}

function formatCreateReply(title, dueAt) {
  if (dueAt) {
    return `Done! I've added "${title}" to your todo list — due ${formatDueShort(dueAt)} ✅`;
  }

  return `Done! I've added "${title}" to your todo list ✅`;
}

function formatCompleteReply(title) {
  return `Nice! 🎉 I've marked "${title}" as completed.`;
}

function formatDeleteReply(title) {
  return `Done! I've removed "${title}" from your todo list.`;
}

function formatEditReply() {
  return "Done! I've updated your todo.";
}

function findTodo(todos, match, { activeOnly = false } = {}) {
  const needle = match.trim().toLowerCase();
  if (!needle) return null;

  let pool = todos;
  if (activeOnly) {
    pool = todos.filter((t) => !t.completed);
  }

  const matches = pool.filter((t) => t.title.toLowerCase().includes(needle));

  if (matches.length === 1) return matches[0];

  const exact = pool.filter((t) => t.title.toLowerCase() === needle);
  if (exact.length === 1) return exact[0];

  if (matches.length > 1) {
    return { ambiguous: matches };
  }

  return null;
}

function ambiguousReply(items, action) {
  const names = items.map((t) => t.title).join(", ");

  if (action === "complete")
    return `which task did you finish? you have: ${names}`;
  if (action === "delete")
    return `which task should I delete? you have: ${names}`;
  return `which task should I update? you have: ${names}`;
}

export async function executeTodoIntent(chatId, intent) {
  if (intent.action === "list") {
    const todos = await getTodos(chatId);
    return formatTodoList(todos, intent.filter || "active");
  }

  if (intent.action === "create") {
    await saveTodo(chatId, intent.title, intent.due_at);
    console.log("Todo saved:", intent.title, intent.due_at || "no due date");
    return formatCreateReply(intent.title, intent.due_at);
  }

  const todos = await getTodos(chatId);
  const activeOnly = intent.action === "complete";
  const found = findTodo(todos, intent.match, { activeOnly });

  if (!found) {
    if (activeOnly) {
      return `couldn't find an active todo matching "${intent.match}"`;
    }
    return `couldn't find "${intent.match}" on your todo list`;
  }

  if (found.ambiguous) {
    return ambiguousReply(found.ambiguous, intent.action);
  }

  if (intent.action === "complete") {
    if (found.completed) {
      return `"${found.title}" is already completed ✅`;
    }

    await completeTodo(chatId, found.id);
    console.log("Todo completed:", found.title);
    return formatCompleteReply(found.title);
  }

  if (intent.action === "delete") {
    await deleteTodo(chatId, found.id);
    console.log("Todo deleted:", found.title);
    return formatDeleteReply(found.title);
  }

  if (intent.action === "edit") {
    await updateTodoTitle(chatId, found.id, intent.title);
    console.log("Todo updated:", found.title, "→", intent.title);
    return formatEditReply();
  }

  return null;
}
