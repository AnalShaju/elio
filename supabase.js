import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import { SHORT_TERM_LIMIT } from "./constants.js";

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
    .select("chat_id, name")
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
      // Never wipe a saved name. Only seed from Telegram when the row is empty.
      ...(existing.name?.trim()
        ? {}
        : name?.trim()
          ? { name: name.trim() }
          : {}),
      username: username || null,
      last_seen: now,
    })
    .eq("chat_id", id);

  if (error) throw error;
  return false;
}

export async function getUserLastSeen(chatId) {
  const id = String(chatId);

  const { data, error } = await supabase
    .from("users")
    .select("last_seen")
    .eq("chat_id", id)
    .maybeSingle();

  if (error) throw error;
  return data?.last_seen || null;
}

function isRealTimezone(tz) {
  if (!tz) return false;
  if (tz === "UTC" || tz === "Etc/UTC") return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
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
  return isRealTimezone(tz) ? tz : null;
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

export async function updateUserName(chatId, name) {
  const id = String(chatId);
  const trimmed = String(name || "").trim();
  if (!trimmed) return null;

  const { data, error } = await supabase
    .from("users")
    .update({ name: trimmed })
    .eq("chat_id", id)
    .select("name")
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

// Returns the most recent N messages, oldest-first — short-term context for the LLM.
export async function getRecentMessages(chatId, limit = SHORT_TERM_LIMIT) {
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

export async function getMessageCount(chatId) {
  const id = String(chatId);

  const { count, error } = await supabase
    .from("messages")
    .select("*", { count: "exact", head: true })
    .eq("chat_id", id);

  if (error) throw error;
  return count || 0;
}

// Oldest-first slice for summarizing messages that left the short-term window.
export async function getMessagesRange(chatId, offset, limit) {
  const id = String(chatId);
  if (limit <= 0) return [];

  const { data, error } = await supabase
    .from("messages")
    .select("role, content")
    .eq("chat_id", id)
    .order("created_at", { ascending: true })
    .range(offset, offset + limit - 1);

  if (error) throw error;
  return data || [];
}

function isMissingColumnError(error) {
  const msg = String(error?.message || error || "");
  return (
    error?.code === "42703" ||
    error?.code === "PGRST204" ||
    /conversation_summary|summarized_message_count/i.test(msg)
  );
}

// Optional columns on users — backward compatible if not migrated yet:
// ALTER TABLE users ADD COLUMN IF NOT EXISTS conversation_summary TEXT;
// ALTER TABLE users ADD COLUMN IF NOT EXISTS summarized_message_count INTEGER DEFAULT 0;
export async function getConversationSummary(chatId) {
  const id = String(chatId);

  try {
    const { data, error } = await supabase
      .from("users")
      .select("conversation_summary, summarized_message_count")
      .eq("chat_id", id)
      .maybeSingle();

    if (error) {
      if (isMissingColumnError(error)) {
        return { summary: null, summarizedMessageCount: 0 };
      }
      throw error;
    }

    return {
      summary: data?.conversation_summary?.trim() || null,
      summarizedMessageCount: Number(data?.summarized_message_count) || 0,
    };
  } catch (err) {
    if (isMissingColumnError(err)) {
      return { summary: null, summarizedMessageCount: 0 };
    }
    throw err;
  }
}

export async function updateConversationSummary(
  chatId,
  summary,
  summarizedMessageCount,
) {
  const id = String(chatId);

  try {
    const { error } = await supabase
      .from("users")
      .update({
        conversation_summary: summary,
        summarized_message_count: summarizedMessageCount,
      })
      .eq("chat_id", id);

    if (error) {
      if (isMissingColumnError(error)) return;
      throw error;
    }
  } catch (err) {
    if (isMissingColumnError(err)) return;
    throw err;
  }
}

// Pending reminders at the same scheduled time (within 1 minute).
const SAME_TIME_TOLERANCE_MS = 60_000;

export async function getLastPendingReminder(chatId) {
  const id = String(chatId);

  const { data, error } = await supabase
    .from("reminders")
    .select("id, title, remind_at")
    .eq("chat_id", id)
    .eq("completed", false)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return data;
}

export async function getPendingReminders(chatId) {
  const id = String(chatId);

  const { data, error } = await supabase
    .from("reminders")
    .select("id, title, remind_at")
    .eq("chat_id", id)
    .eq("completed", false)
    .order("remind_at", { ascending: true });

  if (error) throw error;
  return data || [];
}

async function findPendingAtSameTime(chatId, remindAt) {
  const id = String(chatId);
  const target = new Date(remindAt).getTime();

  const { data, error } = await supabase
    .from("reminders")
    .select("id, title, remind_at")
    .eq("chat_id", id)
    .eq("completed", false);

  if (error) throw error;

  return (data || []).filter((row) => {
    const diff = Math.abs(new Date(row.remind_at).getTime() - target);
    return diff <= SAME_TIME_TOLERANCE_MS;
  });
}

async function cancelPendingAtSameTime(chatId, remindAt) {
  const toCancel = await findPendingAtSameTime(chatId, remindAt);
  if (toCancel.length === 0) return;

  const { error: cancelError } = await supabase
    .from("reminders")
    .update({ completed: true })
    .in(
      "id",
      toCancel.map((row) => row.id),
    );

  if (cancelError) throw cancelError;
}

export async function cancelReminderById(reminderId) {
  const { data, error } = await supabase
    .from("reminders")
    .update({ completed: true })
    .eq("id", reminderId)
    .eq("completed", false)
    .select("id, title, remind_at")
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  return {
    id: data.id,
    title: data.title,
    remind_at: data.remind_at,
  };
}

export async function findPendingByTitle(chatId, title) {
  const needle = String(title || "").trim().toLowerCase();
  if (!needle) return null;

  const pending = await getPendingReminders(chatId);
  if (pending.length === 0) return null;

  const exact = pending.find((row) => row.title.toLowerCase() === needle);
  if (exact) return exact;

  return (
    pending.find((row) => {
      const hay = row.title.toLowerCase();
      return hay.includes(needle) || needle.includes(hay);
    }) || null
  );
}

export async function updatePendingReminderTime(reminderId, remindAt) {
  const { data, error } = await supabase
    .from("reminders")
    .update({ remind_at: remindAt })
    .eq("id", reminderId)
    .eq("completed", false)
    .select("id, title, remind_at")
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  return {
    id: data.id,
    title: data.title,
    remind_at: data.remind_at,
  };
}

export async function updateLastPendingReminder(chatId, newTitle, remindAt = null) {
  const id = String(chatId);
  let target = await getLastPendingReminder(chatId);

  if (!target) return null;

  if (remindAt) {
    const atSameTime = await findPendingAtSameTime(id, remindAt);
    if (atSameTime.length === 1) {
      target = atSameTime[0];
    }
  }

  const trimmed = String(newTitle).trim();
  if (!trimmed || trimmed === target.title) return null;

  const previousTitle = target.title;

  const { data, error } = await supabase
    .from("reminders")
    .update({ title: trimmed })
    .eq("id", target.id)
    .eq("completed", false)
    .select("id, title, remind_at")
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  return {
    id: data.id,
    previousTitle,
    title: data.title,
    remind_at: data.remind_at,
  };
}

export async function saveReminder(chatId, title, remindAt) {
  const id = String(chatId);
  const trimmed = String(title).trim();

  const pendingAtSameTime = await findPendingAtSameTime(id, remindAt);

  // One pending row at this time — update title in place (e.g. mom → dad).
  if (pendingAtSameTime.length === 1) {
    const { error } = await supabase
      .from("reminders")
      .update({ title: trimmed })
      .eq("id", pendingAtSameTime[0].id)
      .eq("completed", false);

    if (error) throw error;
    return;
  }

  // Multiple pending at same time — cancel duplicates, then insert fresh.
  if (pendingAtSameTime.length > 1) {
    await cancelPendingAtSameTime(id, remindAt);
  }

  // Cancel older pending reminders for the same task title at a different time.
  const { error: cancelError } = await supabase
    .from("reminders")
    .update({ completed: true })
    .eq("chat_id", id)
    .eq("title", trimmed)
    .eq("completed", false);

  if (cancelError) throw cancelError;

  const { error } = await supabase.from("reminders").insert({
    chat_id: id,
    title: trimmed,
    remind_at: remindAt,
    completed: false,
  });

  if (error) throw error;
}

export async function claimReminder(reminderId) {
  const { data, error } = await supabase
    .from("reminders")
    .update({ completed: true })
    .eq("id", reminderId)
    .eq("completed", false)
    .select("id, chat_id, title")
    .maybeSingle();

  if (error) throw error;
  return data;
}

export async function releaseReminder(reminderId) {
  const { error } = await supabase
    .from("reminders")
    .update({ completed: false })
    .eq("id", reminderId)
    .eq("completed", true);

  if (error) throw error;
}
