import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";

dotenv.config();

// Supabase client needs the project URL, not the /rest/v1 path.
const SUPABASE_URL = process.env.SUPABASE_URL?.replace(/\/rest\/v1\/?$/, "").replace(/\/$/, "");
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_KEY) {
  throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env");
}

export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

// Create the user if they are new, otherwise update last_seen.
export async function ensureUser(chatId, name, username) {
  const id = String(chatId);

  const { data: existing, error: findError } = await supabase
    .from("users")
    .select("chat_id")
    .eq("chat_id", id)
    .maybeSingle();

  if (findError) throw findError;

  const now = new Date().toISOString();

  if (!existing) {
    const { error } = await supabase.from("users").insert({
      chat_id: id,
      name: name || null,
      username: username || null,
      onboarded: false,
      check_in_enabled: false,
      last_seen: now,
    });

    if (error) throw error;
    return true;
  }

  const { error } = await supabase
    .from("users")
    .update({
      name: name || null,
      username: username || null,
      last_seen: now,
    })
    .eq("chat_id", id);

  if (error) throw error;
  return false;
}

export async function getUserTimezone(chatId) {
  const id = String(chatId);

  const { data, error } = await supabase
    .from("users")
    .select("timezone")
    .eq("chat_id", id)
    .maybeSingle();

  if (error) throw error;

  const tz = data?.timezone?.trim();
  return tz || null;
}

export async function updateUserTimezone(chatId, timezone) {
  const id = String(chatId);

  const { error } = await supabase
    .from("users")
    .update({ timezone })
    .eq("chat_id", id);

  if (error) throw error;
}

export async function getUserName(chatId) {
  const id = String(chatId);

  const { data, error } = await supabase
    .from("users")
    .select("name")
    .eq("chat_id", id)
    .maybeSingle();

  if (error) throw error;

  return data?.name?.trim() || null;
}

export async function saveMessage(chatId, role, content) {
  const id = String(chatId);

  const { error } = await supabase.from("messages").insert({
    chat_id: id,
    role,
    content,
  });

  if (error) throw error;
}

// Returns the last N messages oldest-first, ready for the LLM.
export async function getRecentMessages(chatId, limit = 20) {
  const id = String(chatId);

  const { data, error } = await supabase
    .from("messages")
    .select("role, content")
    .eq("chat_id", id)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) throw error;

  return (data || []).reverse();
}

export async function saveReminder(chatId, title, remindAt) {
  const id = String(chatId);

  const { error } = await supabase.from("reminders").insert({
    chat_id: id,
    title,
    remind_at: remindAt,
    completed: false,
  });

  if (error) throw error;
}

export async function saveTodo(chatId, title, dueAt = null) {
  const id = String(chatId);

  const row = {
    chat_id: id,
    title,
    completed: false,
  };

  if (dueAt) {
    row.due_at = dueAt;
  }

  const { error } = await supabase.from("todos").insert(row);

  if (error) throw error;
}

export async function getTodos(chatId) {
  const id = String(chatId);

  const { data, error } = await supabase
    .from("todos")
    .select("id, title, due_at, completed, completed_at")
    .eq("chat_id", id)
    .order("created_at", { ascending: true });

  if (error) throw error;

  return data || [];
}

export async function completeTodo(chatId, todoId) {
  const id = String(chatId);

  const { error } = await supabase
    .from("todos")
    .update({ completed: true, completed_at: new Date().toISOString() })
    .eq("id", todoId)
    .eq("chat_id", id);

  if (error) throw error;
}

export async function deleteTodo(chatId, todoId) {
  const id = String(chatId);

  const { error } = await supabase
    .from("todos")
    .delete()
    .eq("id", todoId)
    .eq("chat_id", id);

  if (error) throw error;
}

export async function updateTodoTitle(chatId, todoId, title) {
  const id = String(chatId);

  const { error } = await supabase
    .from("todos")
    .update({ title })
    .eq("id", todoId)
    .eq("chat_id", id);

  if (error) throw error;
}

export async function markReminderCompleted(reminderId) {
  const { data, error } = await supabase
    .from("reminders")
    .update({ completed: true })
    .eq("id", reminderId)
    .eq("completed", false)
    .select("id")
    .maybeSingle();

  if (error) throw error;
  if (!data) {
    throw new Error("Reminder already completed or not found");
  }
}
