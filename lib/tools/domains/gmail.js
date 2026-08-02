import { rememberGmailContext } from "../../core/session.js";
import { executeComposioSlug } from "../composioExecute.js";

function asArray(v) {
  if (Array.isArray(v)) return v;
  if (v == null) return [];
  return [v];
}

function extractEmailArray(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  for (const key of [
    "messages",
    "emails",
    "threads",
    "items",
    "data",
    "details",
    "response_data",
    "response",
  ]) {
    const v = data[key];
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") {
      const nested = extractEmailArray(v);
      if (nested.length) return nested;
    }
  }
  return [];
}

function pickMessageId(m) {
  return (
    m?.messageId ||
    m?.message_id ||
    m?.id ||
    m?.message?.id ||
    null
  );
}

function pickThreadId(m) {
  return m?.threadId || m?.thread_id || m?.thread?.id || null;
}

function compactMessage(m) {
  if (!m || typeof m !== "object") return null;
  const messageId = pickMessageId(m);
  const threadId = pickThreadId(m);
  return {
    messageId: messageId || null,
    threadId: threadId || null,
    subject: m.subject || m.Subject || m.payload?.headers?.subject || null,
    from: m.from || m.sender || m.From || null,
    to: m.to || m.To || null,
    date: m.date || m.internalDate || m.Date || null,
    snippet: m.snippet || m.preview || m.messageText || null,
    labelIds: m.labelIds || m.label_ids || m.labels || null,
    attachmentList:
      m.attachmentList ||
      m.attachment_list ||
      m.attachments ||
      null,
  };
}

function compactGmailToolData(slug, data) {
  const s = String(slug || "");

  if (/GMAIL_FETCH_EMAILS|GMAIL_LIST_MESSAGES|GMAIL_LIST_THREADS/i.test(s)) {
    const raw = extractEmailArray(data);
    const messages = raw.map(compactMessage).filter(Boolean).slice(0, 25);
    return {
      count: messages.length,
      messages,
      nextPageToken: data?.nextPageToken || data?.next_page_token || null,
      note: "Summarize in plain chat. Prefer subject/from/snippet. Use messageId/threadId for reply/forward/label/delete.",
    };
  }

  if (
    /GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID|GMAIL_FETCH_MESSAGE_BY_THREAD_ID/i.test(
      s,
    )
  ) {
    const messages = extractEmailArray(data);
    if (messages.length) {
      return {
        count: messages.length,
        messages: messages.map(compactMessage).filter(Boolean).slice(0, 20),
        note: "Use these messageId/threadId values for reply/forward/modify.",
      };
    }
    const one = compactMessage(data);
    return one
      ? { ...one, note: "Use messageId/threadId for follow-up actions." }
      : data;
  }

  if (/GMAIL_LIST_LABELS/i.test(s)) {
    const labels = extractEmailArray(data).length
      ? extractEmailArray(data)
      : asArray(data?.labels);
    return {
      count: labels.length,
      labels: labels
        .filter((l) => l && typeof l === "object")
        .map((l) => ({
          id: l.id || null,
          name: l.name || null,
          type: l.type || null,
        }))
        .slice(0, 80),
      note: "Use label id (not display name) for add/remove label tools. System: INBOX, STARRED, IMPORTANT, UNREAD, TRASH.",
    };
  }

  if (/GMAIL_LIST_DRAFTS/i.test(s)) {
    const drafts = extractEmailArray(data);
    return {
      count: drafts.length,
      drafts: drafts.slice(0, 20),
      note: "Use draft id with SEND_DRAFT / UPDATE_DRAFT / DELETE_DRAFT.",
    };
  }

  return data;
}

function nonEmptyString(...vals) {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (Array.isArray(v)) {
      const joined = v
        .filter((x) => typeof x === "string" && x.trim())
        .join("\n")
        .trim();
      if (joined) return joined;
    }
  }
  return null;
}

/**
 * Normalize aliases so confirm preview + Composio execute use the same fields.
 * Exported for the confirmation gate to canonicalize before storing pending args.
 */
export function normalizeGmailToolArguments(slug, args) {
  const out = { ...(args && typeof args === "object" ? args : {}) };
  const s = String(slug || "");

  if (!out.user_id && !out.userId) out.user_id = "me";

  // Common aliases from the model.
  const mid =
    out.message_id ||
    out.messageId ||
    out.id ||
    out.msg_id ||
    out.msgId ||
    null;
  if (mid && !/BATCH_MODIFY/i.test(s) && !out.message_id) {
    out.message_id = String(mid);
  }

  const tid = out.thread_id || out.threadId || null;
  if (tid && !out.thread_id) out.thread_id = String(tid);

  if (/GMAIL_SEND_EMAIL|GMAIL_CREATE_EMAIL_DRAFT/i.test(s)) {
    const to = nonEmptyString(
      out.recipient_email,
      out.to,
      out.recipient,
      out.email,
      out.email_address,
    );
    if (to) out.recipient_email = to;

    const subject = nonEmptyString(out.subject, out.title, out.Subject);
    const body = nonEmptyString(
      out.body,
      out.message_body,
      out.message,
      out.text,
      out.content,
      out.email_body,
      out.html_body,
      out.body_text,
      out.mail_body,
    );
    if (subject) out.subject = subject;
    else delete out.subject;
    if (body) out.body = body;
    else delete out.body;
  }

  if (/GMAIL_REPLY_TO_THREAD/i.test(s)) {
    const body = nonEmptyString(
      out.message_body,
      out.body,
      out.message,
      out.text,
      out.content,
    );
    if (body) out.message_body = body;
    else delete out.message_body;
    if (!out.thread_id && out.threadId) out.thread_id = out.threadId;

    const to = nonEmptyString(out.recipient_email, out.to, out.recipient);
    if (to) out.recipient_email = to;
  }

  if (/GMAIL_FORWARD_MESSAGE/i.test(s)) {
    const to = nonEmptyString(out.recipient_email, out.to, out.recipient);
    if (to) out.recipient_email = to;
    const extra = nonEmptyString(
      out.additional_text,
      out.body,
      out.message,
      out.text,
    );
    if (extra) out.additional_text = extra;
  }

  if (/GMAIL_BATCH_MODIFY_MESSAGES/i.test(s)) {
    if (!out.messageIds && !out.message_ids) {
      const ids =
        out.messageIds ||
        out.message_ids ||
        out.ids ||
        (out.message_id ? [out.message_id] : null) ||
        (out.messageId ? [out.messageId] : null);
      if (ids) out.messageIds = asArray(ids).filter(Boolean);
    }
    if (out.add_label_ids && !out.addLabelIds) {
      out.addLabelIds = asArray(out.add_label_ids);
    }
    if (out.remove_label_ids && !out.removeLabelIds) {
      out.removeLabelIds = asArray(out.remove_label_ids);
    }
  }

  if (/GMAIL_ADD_LABEL_TO_EMAIL/i.test(s)) {
    if (out.label_ids && !out.add_label_ids) {
      out.add_label_ids = asArray(out.label_ids);
    }
    if (out.label && !out.add_label_ids) {
      out.add_label_ids = [out.label];
    }
  }

  // Archive = remove INBOX via batch modify if the model only said "archive".
  if (/GMAIL_BATCH_MODIFY_MESSAGES/i.test(s) && out.archive === true) {
    const remove = asArray(out.removeLabelIds || out.remove_label_ids);
    if (!remove.includes("INBOX")) remove.push("INBOX");
    out.removeLabelIds = remove;
    delete out.archive;
  }

  return out;
}

function rememberFromResult(userId, slug, data, args) {
  if (!userId) return;
  const s = String(slug || "");
  const compact = compactGmailToolData(slug, data);
  let messageId =
    compact?.messageId ||
    args?.message_id ||
    args?.messageId ||
    null;
  let threadId =
    compact?.threadId ||
    args?.thread_id ||
    args?.threadId ||
    null;
  let subject = compact?.subject || args?.subject || null;

  if (Array.isArray(compact?.messages) && compact.messages.length) {
    const first = compact.messages[0];
    messageId = messageId || first.messageId;
    threadId = threadId || first.threadId;
    subject = subject || first.subject;
  }

  if (
    /FETCH|LIST_THREADS|SEND_EMAIL|REPLY|FORWARD|CREATE_EMAIL_DRAFT/i.test(s) &&
    (messageId || threadId)
  ) {
    rememberGmailContext(userId, { messageId, threadId, subject });
  }
}

/**
 * @param {string} slug
 * @returns {import("../types.js").Tool}
 */
export function makeGmailTool(slug) {
  return {
    name: slug,
    description: "",
    inputSchema: { type: "object", properties: {} },
    async execute(args, context = {}) {
      const normalized = normalizeGmailToolArguments(slug, args);
      const result = await executeComposioSlug(slug, normalized, {
        userId: context.userId,
        connectedAccountId: context.connectedAccountId,
      });

      if (result?.successful === false) {
        throw new Error(String(result?.error || "gmail tool failed"));
      }

      const data = result?.data ?? {};
      rememberFromResult(context.userId, slug, data, normalized);
      return compactGmailToolData(slug, data);
    },
  };
}

/**
 * @param {string[]} slugs
 * @returns {import("../types.js").Tool[]}
 */
export function buildGmailTools(slugs) {
  return slugs.map(makeGmailTool);
}
