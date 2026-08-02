/**
 * Confirmation gate for create / update / delete / send tools.
 * Read-only tools run immediately; mutating tools pause for Yes / Edit / Cancel.
 */

import {
  isAuthFailureMessage,
  listActiveConnectedAccount,
} from "../integrations/connectedAccounts.js";
import { getLLMProvider } from "../llm/index.js";
import { toolExecutor } from "../tools/index.js";
import { NeedsConnectError } from "./errors.js";
import { normalizeGmailToolArguments } from "../tools/domains/gmail.js";
import {
  clearPendingAction,
  getPendingAction,
  setPendingAction,
  updatePendingAction,
} from "./session.js";

/** Tools that change remote state — must preview + confirm first. */
const CONFIRM_PATTERNS = [
  /^GMAIL_SEND_/i,
  /^GMAIL_CREATE_EMAIL_DRAFT$/i,
  /^GMAIL_UPDATE_DRAFT$/i,
  /^GMAIL_DELETE_/i,
  /^GMAIL_REPLY_/i,
  /^GMAIL_FORWARD_/i,
  /^GMAIL_MOVE_TO_TRASH$/i,
  /^GMAIL_MOVE_THREAD_TO_TRASH$/i,
  /^GMAIL_UNTRASH_/i,
  /^GMAIL_BATCH_MODIFY_/i,
  /^GMAIL_ADD_LABEL_/i,
  /^GMAIL_MODIFY_THREAD_LABELS$/i,
  /^GMAIL_CREATE_LABEL$/i,
  /^GOOGLECALENDAR_CREATE_/i,
  /^GOOGLECALENDAR_QUICK_ADD$/i,
  /^GOOGLECALENDAR_UPDATE_/i,
  /^GOOGLECALENDAR_DELETE_/i,
  /^GOOGLETASKS_INSERT_/i,
  /^GOOGLETASKS_PATCH_/i,
  /^GOOGLETASKS_DELETE_/i,
  /^GOOGLEDOCS_CREATE_/i,
  /^GOOGLEDOCS_INSERT_TEXT_ACTION$/i,
  /^GOOGLEDOCS_UPDATE_/i,
  /^GOOGLEDRIVE_CREATE_/i,
  /^GOOGLEDRIVE_COPY_/i,
  /^GOOGLEDRIVE_MOVE_FILE$/i,
  /^GOOGLEDRIVE_TRASH_FILE$/i,
  /^GOOGLEDRIVE_UNTRASH_FILE$/i,
  /^GOOGLEDRIVE_CREATE_PERMISSION$/i,
  /^GITHUB_CREATE_/i,
  /^GITHUB_CLOSE_/i,
  /^GITHUB_RE_RUN_/i,
];

export function requiresConfirmation(toolName) {
  const n = String(toolName || "");
  if (!n) return false;
  return CONFIRM_PATTERNS.some((re) => re.test(n));
}

function clip(s, max = 1200) {
  const t = String(s || "").trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

function firstString(...vals) {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (Array.isArray(v) && v.length) {
      const joined = v.filter((x) => typeof x === "string" && x.trim()).join(", ");
      if (joined) return joined;
    }
  }
  return null;
}

function actionVerb(toolName, args = {}) {
  const n = String(toolName || "");
  const argsJson = JSON.stringify(args || {});
  if (/SEND_EMAIL|SEND_DRAFT/i.test(n)) return "send this email";
  if (/REPLY_/i.test(n)) return "send this reply";
  if (/FORWARD_/i.test(n)) return "forward this email";
  if (/CREATE_EMAIL_DRAFT|UPDATE_DRAFT/i.test(n)) return "save this draft";
  if (/DELETE_MESSAGE|MOVE_TO_TRASH|MOVE_THREAD_TO_TRASH|DELETE_DRAFT/i.test(n)) {
    return "delete this";
  }
  if (/BATCH_MODIFY/i.test(n) && /\bINBOX\b/i.test(argsJson)) {
    return "archive these emails";
  }
  if (/BATCH_MODIFY|ADD_LABEL|MODIFY_THREAD/i.test(n)) return "update these emails";
  if (/CREATE_EVENT|QUICK_ADD/i.test(n)) return "create this calendar event";
  if (/UPDATE_EVENT/i.test(n)) return "update this calendar event";
  if (/DELETE_EVENT/i.test(n)) return "delete this calendar event";
  if (/INSERT_TASK/i.test(n)) return "add this task";
  if (/PATCH_TASK/i.test(n)) return "update this task";
  if (/DELETE_TASK/i.test(n)) return "delete this task";
  if (/GOOGLEDOCS_CREATE_/i.test(n)) return "create this Google Doc";
  if (/GOOGLEDOCS_INSERT_TEXT_ACTION|GOOGLEDOCS_UPDATE_/i.test(n)) {
    return "update this Google Doc";
  }
  if (/GOOGLEDRIVE_CREATE_FOLDER/i.test(n)) return "create this folder";
  if (/GOOGLEDRIVE_CREATE_FILE/i.test(n)) return "create this Drive file";
  if (/GOOGLEDRIVE_COPY_/i.test(n)) return "copy this file";
  if (/GOOGLEDRIVE_MOVE_FILE/i.test(n)) return "move this file";
  if (/GOOGLEDRIVE_TRASH_FILE/i.test(n)) return "trash this file";
  if (/GOOGLEDRIVE_UNTRASH_FILE/i.test(n)) return "restore this file";
  if (/GOOGLEDRIVE_CREATE_PERMISSION/i.test(n)) return "share this file";
  if (/CREATE_AN_ISSUE_COMMENT/i.test(n)) return "post this comment";
  if (/CREATE_AN_ISSUE/i.test(n)) return "create this GitHub issue";
  if (/CLOSE_ISSUE/i.test(n)) return "close this issue";
  if (/RE_RUN_FAILED/i.test(n)) return "rerun the failed jobs";
  if (/RE_RUN_A_WORKFLOW/i.test(n)) return "rerun this workflow";
  return "do this";
}

/**
 * Build a plain-text preview of what will happen (no markdown).
 */
export function buildActionPreview(toolName, args = {}) {
  const a = args && typeof args === "object" ? args : {};
  const n = String(toolName || "");
  const verb = actionVerb(n, a);
  const lines = [];

  if (/GMAIL_SEND_EMAIL|GMAIL_CREATE_EMAIL_DRAFT/i.test(n)) {
    const to = firstString(a.recipient_email, a.to, a.cc);
    const subject = firstString(a.subject, a.title) || "(no subject)";
    const body = firstString(a.body, a.message, a.text, a.content) || "(empty body)";
    lines.push(
      /DRAFT/i.test(n)
        ? "Here's the draft I'm about to save:"
        : "Here's the email I'm about to send:",
    );
    lines.push("");
    lines.push(`to: ${to || "(missing)"}`);
    if (a.cc) lines.push(`cc: ${firstString(a.cc)}`);
    lines.push(`subject: ${subject}`);
    lines.push("");
    lines.push(clip(body, 1500));
  } else if (/GMAIL_REPLY_/i.test(n)) {
    const body = firstString(a.message_body, a.body, a.message, a.text) || "(empty)";
    lines.push("Here's the reply I'm about to send:");
    lines.push("");
    if (a.thread_id || a.threadId) {
      lines.push(`thread: ${a.thread_id || a.threadId}`);
    }
    if (a.recipient_email || a.to) {
      lines.push(`to: ${firstString(a.recipient_email, a.to)}`);
    }
    if (a.cc) lines.push(`cc: ${firstString(a.cc)}`);
    lines.push("");
    lines.push(clip(body, 1500));
  } else if (/GMAIL_FORWARD_/i.test(n)) {
    lines.push("Here's the forward I'm about to send:");
    lines.push("");
    lines.push(`to: ${firstString(a.recipient_email, a.to) || "(missing)"}`);
    if (a.message_id || a.messageId) {
      lines.push(`message: ${a.message_id || a.messageId}`);
    }
    const body = firstString(a.additional_text, a.body, a.message);
    if (body) {
      lines.push("");
      lines.push(clip(body, 800));
    }
  } else if (/GMAIL_BATCH_MODIFY|GMAIL_MOVE_TO_TRASH|GMAIL_DELETE_/i.test(n)) {
    const remove = firstString(a.removeLabelIds, a.remove_label_ids);
    const add = firstString(a.addLabelIds, a.add_label_ids);
    const ids = firstString(a.messageIds, a.message_ids, a.message_id, a.messageId);
    if (remove && /\bINBOX\b/i.test(remove) && !/TRASH|DELETE/i.test(n)) {
      lines.push("I'm about to archive these emails (remove from inbox).");
    } else if (/TRASH|DELETE/i.test(n)) {
      lines.push("I'm about to delete / trash this mail.");
    } else {
      lines.push("I'm about to update labels on these emails.");
    }
    if (ids) lines.push(`messages: ${clip(ids, 200)}`);
    if (add) lines.push(`add labels: ${add}`);
    if (remove) lines.push(`remove labels: ${remove}`);
  } else if (/GOOGLECALENDAR_CREATE_EVENT|GOOGLECALENDAR_QUICK_ADD/i.test(n)) {
    lines.push("Here's the calendar event I'm about to create:");
    lines.push("");
    lines.push(`title: ${firstString(a.summary, a.title, a.text, a.description) || "(untitled)"}`);
    if (a.start_datetime || a.start) {
      lines.push(`start: ${firstString(a.start_datetime, a.start)}`);
    }
    if (a.end_datetime || a.end) {
      lines.push(`end: ${firstString(a.end_datetime, a.end)}`);
    }
    if (a.timezone) lines.push(`timezone: ${a.timezone}`);
    if (a.description && a.summary) lines.push(`notes: ${clip(a.description, 400)}`);
  } else if (/GOOGLECALENDAR_DELETE_EVENT/i.test(n)) {
    lines.push("I'm about to delete this calendar event.");
    lines.push(`event id: ${firstString(a.event_id, a.eventId, a.id) || "(missing)"}`);
  } else if (/GOOGLECALENDAR_UPDATE_EVENT/i.test(n)) {
    lines.push("I'm about to update this calendar event:");
    lines.push(`event id: ${firstString(a.event_id, a.eventId, a.id) || "(missing)"}`);
    if (a.summary) lines.push(`title: ${a.summary}`);
    if (a.start_datetime) lines.push(`start: ${a.start_datetime}`);
    if (a.end_datetime) lines.push(`end: ${a.end_datetime}`);
  } else if (/GOOGLETASKS_INSERT_TASK/i.test(n)) {
    lines.push("Here's the task I'm about to add:");
    lines.push(`title: ${firstString(a.title, a.task, a.notes) || "(untitled)"}`);
    if (a.due) lines.push(`due: ${a.due}`);
  } else if (/GOOGLETASKS_DELETE_TASK/i.test(n)) {
    lines.push("I'm about to delete this task.");
    lines.push(`task id: ${firstString(a.task_id, a.taskId, a.id) || "(missing)"}`);
  } else if (/GOOGLEDOCS_CREATE_/i.test(n)) {
    lines.push("Here's the google doc I'm about to create:");
    lines.push(`title: ${firstString(a.title, a.name) || "Untitled"}`);
    const body = firstString(
      a.markdown_text,
      a.markdown,
      a.text,
      a.content,
      a.body,
    );
    if (body) {
      lines.push("");
      lines.push(clip(body, 1000));
    }
  } else if (/GOOGLEDOCS_INSERT_TEXT_ACTION|GOOGLEDOCS_UPDATE_/i.test(n)) {
    lines.push("I'm about to update this google doc.");
    if (a.document_id || a.documentId || a.id) {
      lines.push(`doc: ${a.document_id || a.documentId || a.id}`);
    }
    const body = firstString(
      a.markdown_text,
      a.markdown,
      a.text,
      a.content,
      a.body,
    );
    if (body) {
      lines.push("");
      lines.push(clip(body, 800));
    }
  } else if (/GOOGLEDRIVE_CREATE_FOLDER/i.test(n)) {
    lines.push("Here's the drive folder I'm about to create:");
    lines.push(`name: ${firstString(a.name, a.title) || "(untitled)"}`);
  } else if (/GOOGLEDRIVE_CREATE_FILE/i.test(n)) {
    lines.push("Here's the drive file I'm about to create:");
    lines.push(`name: ${firstString(a.name, a.title) || "(untitled)"}`);
    const body = firstString(a.text, a.content, a.body);
    if (body) {
      lines.push("");
      lines.push(clip(body, 800));
    }
  } else if (/GOOGLEDRIVE_TRASH_FILE|GOOGLEDRIVE_UNTRASH_FILE|GOOGLEDRIVE_MOVE_FILE|GOOGLEDRIVE_COPY_|GOOGLEDRIVE_CREATE_PERMISSION/i.test(n)) {
    lines.push(`I'm about to ${verb}.`);
    if (a.file_id || a.fileId || a.id) {
      lines.push(`file: ${a.file_id || a.fileId || a.id}`);
    }
    if (a.email_address || a.email || a.role) {
      if (a.email_address || a.email) {
        lines.push(`with: ${firstString(a.email_address, a.email)}`);
      }
      if (a.role) lines.push(`role: ${a.role}`);
    }
  } else if (/GITHUB_CREATE_AN_ISSUE$/i.test(n)) {
    lines.push("Here's the github issue I'm about to open:");
    lines.push("");
    if (a.owner && a.repo) lines.push(`repo: ${a.owner}/${a.repo}`);
    lines.push(`title: ${firstString(a.title) || "(untitled)"}`);
    if (a.body) {
      lines.push("");
      lines.push(clip(a.body, 1000));
    }
  } else if (/GITHUB_CREATE_AN_ISSUE_COMMENT/i.test(n)) {
    lines.push("Here's the comment I'm about to post:");
    if (a.owner && a.repo) lines.push(`repo: ${a.owner}/${a.repo}`);
    if (a.issue_number || a.issueNumber) {
      lines.push(`issue: #${a.issue_number || a.issueNumber}`);
    }
    lines.push("");
    lines.push(clip(firstString(a.body, a.comment) || "(empty)", 1000));
  } else if (/GITHUB_CLOSE_ISSUE/i.test(n)) {
    lines.push("I'm about to close this github issue.");
    if (a.owner && a.repo) lines.push(`repo: ${a.owner}/${a.repo}`);
    lines.push(`issue: #${firstString(a.issue_number, a.issueNumber, a.number) || "?"}`);
  } else if (/GITHUB_RE_RUN_/i.test(n)) {
    lines.push(
      /FAILED/i.test(n)
        ? "I'm about to rerun the failed jobs on this workflow run."
        : "I'm about to rerun this workflow run.",
    );
    if (a.owner && a.repo) lines.push(`repo: ${a.owner}/${a.repo}`);
    if (a.run_id || a.runId) lines.push(`run: ${a.run_id || a.runId}`);
  } else {
    lines.push(`I'm about to ${verb}.`);
    lines.push(`action: ${n}`);
    const keys = Object.keys(a).slice(0, 8);
    for (const k of keys) {
      const v = a[k];
      if (v == null || v === "") continue;
      const shown =
        typeof v === "string" ? clip(v, 200) : clip(JSON.stringify(v), 200);
      lines.push(`${k}: ${shown}`);
    }
  }

  lines.push("");
  lines.push(`Want me to ${verb}?`);
  lines.push("");
  lines.push("Reply with:");
  lines.push("- yes");
  lines.push("- edit");
  lines.push("- cancel");

  return lines.join("\n");
}

/**
 * @returns {'yes'|'edit'|'cancel'|null}
 */
export function parseConfirmReply(text) {
  const t = String(text || "").trim();
  if (!t) return null;

  if (/^(yes|y|yeah|yep|yup|ok|okay|sure|confirm|send it|do it|go ahead|ship it|approve)\.?$/i.test(t)) {
    return "yes";
  }
  if (/^(cancel|no|nope|stop|never ?mind|don't|dont)\.?$/i.test(t)) {
    return "cancel";
  }
  if (/^(edit|change|modify|fix|tweak)\.?$/i.test(t)) {
    return "edit";
  }
  // "yes send it" / "yes, send"
  if (/^(yes|yeah|yep|ok|sure)\b.{0,40}\b(send|do|confirm|go)\b/i.test(t) && t.length < 60) {
    return "yes";
  }
  if (/^(cancel|never ?mind)\b/i.test(t) && t.length < 40) return "cancel";
  if (/^edit\b[:\s-]/i.test(t)) return "edit";
  return null;
}

function needsConnectType(integration) {
  if (integration === "drive") return "gdrive_needs_connect";
  return `${integration}_needs_connect`;
}

function integrationForTool(name) {
  const n = String(name || "");
  if (n.startsWith("GOOGLECALENDAR_")) return "calendar";
  if (n.startsWith("GOOGLETASKS_")) return "tasks";
  if (n.startsWith("GOOGLEDOCS_")) return "docs";
  if (n.startsWith("GOOGLEDRIVE_")) return "drive";
  if (n.startsWith("GITHUB_")) return "github";
  if (n.startsWith("GMAIL_")) return "gmail";
  return null;
}

/** Canonicalize tool args before preview/store/execute so aliases aren't lost. */
function prepareConfirmArgs(toolName, args) {
  const raw = args && typeof args === "object" ? args : {};
  if (String(toolName || "").startsWith("GMAIL_")) {
    return normalizeGmailToolArguments(toolName, raw);
  }
  return { ...raw };
}

function gmailSendMissingContent(toolName, args) {
  const n = String(toolName || "");
  if (/GMAIL_SEND_EMAIL|GMAIL_CREATE_EMAIL_DRAFT/i.test(n)) {
    const subject = typeof args.subject === "string" ? args.subject.trim() : "";
    const body = typeof args.body === "string" ? args.body.trim() : "";
    return !subject && !body;
  }
  if (/GMAIL_REPLY_TO_THREAD/i.test(n)) {
    const body =
      typeof args.message_body === "string" ? args.message_body.trim() : "";
    return !body;
  }
  return false;
}

/**
 * Pause before a mutating tool — store pending + return preview reply.
 */
export function pauseForConfirmation({
  userId,
  toolName,
  args,
  userMessage,
  integration = null,
} = {}) {
  const uid = String(userId || "").trim();
  if (!uid || !toolName) return null;

  const prepared = prepareConfirmArgs(toolName, args);

  // Don't ask Yes on a send/reply that Composio will reject as empty.
  if (gmailSendMissingContent(toolName, prepared)) {
    return {
      reply:
        "I couldn't draft that email — subject and body were empty. Tell me who it's to and what to say, and I'll try again.",
      awaitingConfirmation: false,
    };
  }

  const preview = buildActionPreview(toolName, prepared);
  setPendingAction(uid, {
    toolName,
    args: prepared,
    userMessage: String(userMessage || ""),
    integration: integration || integrationForTool(toolName),
    preview,
    awaitingEdit: false,
  });

  return {
    reply: preview,
    awaitingConfirmation: true,
  };
}

async function mergeEditedArgs({ toolName, args, editMessage }) {
  const llm = getLLMProvider();
  if (!llm.isConfigured()) {
    return { ...args, _edit_note: String(editMessage || "") };
  }

  const response = await llm.chat({
    messages: [
      {
        role: "system",
        content:
          "You update tool arguments based on the user's edit request. Output ONLY valid JSON object of the full updated arguments. Keep unchanged fields. No markdown.",
      },
      {
        role: "user",
        content: `Tool: ${toolName}\nCurrent args JSON:\n${JSON.stringify(args || {}, null, 2)}\n\nUser edit request:\n${editMessage}`,
      },
    ],
    maxTokens: 800,
    temperature: 0.2,
    timeoutMs: llm.defaultTimeoutMs,
    jsonMode: true,
    tools: null,
    toolChoice: "none",
  });

  const raw = String(response.content || "").trim();
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // fall through
  }
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1));
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // keep old args
    }
  }
  return args;
}

function successLine(toolName, data) {
  const n = String(toolName || "");
  if (/GMAIL_SEND_EMAIL|GMAIL_SEND_DRAFT|GMAIL_REPLY_|GMAIL_FORWARD_/i.test(n)) {
    return "sent.";
  }
  if (/GMAIL_CREATE_EMAIL_DRAFT/i.test(n)) return "draft saved.";
  if (/GMAIL_BATCH_MODIFY/i.test(n)) return "updated.";
  if (/GMAIL_MOVE_TO_TRASH|GMAIL_DELETE_/i.test(n)) return "deleted.";
  if (/GOOGLECALENDAR_CREATE_|QUICK_ADD/i.test(n)) {
    const link = data?.htmlLink || data?.html_url || data?.event_link;
    return link ? `added to your calendar — ${link}` : "added to your calendar.";
  }
  if (/GOOGLECALENDAR_DELETE_/i.test(n)) return "deleted that event.";
  if (/GOOGLECALENDAR_UPDATE_/i.test(n)) return "updated that event.";
  if (/GOOGLETASKS_INSERT_/i.test(n)) return "added the task.";
  if (/GOOGLETASKS_DELETE_/i.test(n)) return "deleted the task.";
  if (/GOOGLEDOCS_CREATE_/i.test(n)) {
    const link =
      data?.documentUrl ||
      data?.document_url ||
      data?.webViewLink ||
      data?.url;
    return link ? `created the doc — ${link}` : "created the doc.";
  }
  if (/GOOGLEDOCS_INSERT_TEXT_ACTION|GOOGLEDOCS_UPDATE_/i.test(n)) {
    return "updated the doc.";
  }
  if (/GOOGLEDRIVE_CREATE_FOLDER/i.test(n)) return "created the folder.";
  if (/GOOGLEDRIVE_CREATE_FILE/i.test(n)) {
    const link = data?.webViewLink || data?.url;
    return link ? `saved to your drive — ${link}` : "saved to your drive.";
  }
  if (/GOOGLEDRIVE_TRASH_FILE/i.test(n)) return "trashed that file.";
  if (/GOOGLEDRIVE_UNTRASH_FILE/i.test(n)) return "restored that file.";
  if (/GOOGLEDRIVE_MOVE_FILE/i.test(n)) return "moved that file.";
  if (/GOOGLEDRIVE_COPY_/i.test(n)) return "copied that file.";
  if (/GOOGLEDRIVE_CREATE_PERMISSION/i.test(n)) return "shared.";
  if (/GITHUB_CREATE_AN_ISSUE$/i.test(n)) {
    const num = data?.number || data?.issue?.number;
    const url = data?.html_url || data?.url;
    if (num && url) return `opened #${num} — ${url}`;
    if (num) return `opened #${num}.`;
    return "opened the issue.";
  }
  if (/GITHUB_CLOSE_/i.test(n)) return "closed.";
  if (/GITHUB_RE_RUN_/i.test(n)) return "rerun started.";
  return "done.";
}

/**
 * Execute a stored pending action after explicit Yes.
 * @returns {Promise<{ reply: string } | { needsConnect: object }>}
 */
export async function executePendingAction(userId, { timezone = null } = {}) {
  const pending = getPendingAction(userId);
  if (!pending?.toolName) {
    return { reply: "Nothing pending — what did you want to do?" };
  }

  const integration = pending.integration || integrationForTool(pending.toolName);
  let connectedAccountId = null;
  if (integration) {
    const account = await listActiveConnectedAccount(userId, integration);
    connectedAccountId = account?.id || null;
  }

  try {
    const prepared = prepareConfirmArgs(pending.toolName, pending.args || {});
    if (gmailSendMissingContent(pending.toolName, prepared)) {
      clearPendingAction(userId);
      return {
        reply:
          "Couldn't send — that draft was missing a subject and body. Say what you want in the email and I'll prepare it again.",
      };
    }

    const data = await toolExecutor.execute(pending.toolName, prepared, {
      userId,
      connectedAccountId,
      timezone,
      confirmed: true,
    });
    clearPendingAction(userId);
    return { reply: successLine(pending.toolName, data) };
  } catch (err) {
    if (err instanceof NeedsConnectError) {
      return { needsConnect: err.toDecision() };
    }
    const msg = String(err?.message || err);
    if (integration && isAuthFailureMessage(msg)) {
      return {
        needsConnect: {
          type: needsConnectType(integration),
          pendingMessage: pending.userMessage || "retry that action",
        },
      };
    }
    clearPendingAction(userId);
    return {
      reply: `couldn't finish that — ${clip(msg, 180)}. try again?`,
    };
  }
}

/**
 * Handle a user message while an action is awaiting confirmation.
 * @returns {Promise<null | { reply: string } | { needsConnect: object }>}
 *   null → no pending action (caller continues normal turn)
 */
export async function resolvePendingConfirmation({
  userId,
  userMessage,
  timezone = null,
} = {}) {
  const uid = String(userId || "").trim();
  if (!uid) return null;

  const pending = getPendingAction(uid);
  if (!pending?.toolName) return null;

  const decision = parseConfirmReply(userMessage);

  if (pending.awaitingEdit) {
    // Any non-cancel message is treated as edit instructions.
    if (decision === "cancel") {
      clearPendingAction(uid);
      return { reply: "Cancelled — nothing sent." };
    }
    const nextArgs = prepareConfirmArgs(
      pending.toolName,
      await mergeEditedArgs({
        toolName: pending.toolName,
        args: pending.args,
        editMessage: userMessage,
      }),
    );
    if (gmailSendMissingContent(pending.toolName, nextArgs)) {
      updatePendingAction(uid, { awaitingEdit: true });
      return {
        reply:
          "Still missing subject/body after that edit. What should the email say?",
      };
    }
    const preview = buildActionPreview(pending.toolName, nextArgs);
    updatePendingAction(uid, {
      args: nextArgs,
      preview,
      awaitingEdit: false,
    });
    return { reply: preview };
  }

  if (decision === "yes") {
    return executePendingAction(uid, { timezone });
  }

  if (decision === "cancel") {
    clearPendingAction(uid);
    return { reply: "Cancelled — nothing changed." };
  }

  if (decision === "edit") {
    // "edit: change subject to X" — apply immediately
    const inline = String(userMessage || "").replace(/^edit\b[:\s-]*/i, "").trim();
    if (inline.length > 2) {
      const nextArgs = await mergeEditedArgs({
        toolName: pending.toolName,
        args: pending.args,
        editMessage: inline,
      });
      const preview = buildActionPreview(pending.toolName, nextArgs);
      updatePendingAction(uid, {
        args: nextArgs,
        preview,
        awaitingEdit: false,
      });
      return { reply: preview };
    }
    updatePendingAction(uid, { awaitingEdit: true });
    return {
      reply: "What should I change? (subject, body, to, time — whatever)",
    };
  }

  // Unrelated new ask — drop pending and let the normal turn handle it.
  const t = String(userMessage || "").trim();
  const looksNew =
    t.length > 48 ||
    /\b(forget (it|that)|never ?mind|instead|also)\b/i.test(t) ||
    /\b(summarize|list|show|find|search|check|what|why|how)\b/i.test(t);
  if (looksNew) {
    clearPendingAction(uid);
    return null;
  }

  // Short ambiguous reply — re-show the preview.
  return {
    reply:
      (pending.preview || buildActionPreview(pending.toolName, pending.args)) +
      "\n\n(Still waiting — yes, edit, or cancel)",
  };
}
