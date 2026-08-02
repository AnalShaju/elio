import { ToolRegistry } from "./registry.js";
import { buildCalendarTools } from "./domains/calendar.js";
import { buildTasksTools } from "./domains/tasks.js";
import { buildDocsTools } from "./domains/docs.js";
import { buildGithubTools } from "./domains/github.js";
import { buildGmailTools } from "./domains/gmail.js";
import { buildDriveTools } from "./domains/drive.js";
import { searchTools } from "./domains/search.js";
import { accountTools } from "./domains/account.js";

/**
 * Canonical slug lists exposed to the planner / Composio tools.get.
 */
export const CALENDAR_TOOL_SLUGS = [
  "GOOGLECALENDAR_CREATE_EVENT",
  "GOOGLECALENDAR_QUICK_ADD",
  "GOOGLECALENDAR_FIND_EVENT",
  "GOOGLECALENDAR_EVENTS_LIST",
  "GOOGLECALENDAR_UPDATE_EVENT",
  "GOOGLECALENDAR_DELETE_EVENT",
  "GOOGLECALENDAR_FIND_FREE_SLOTS",
];

export const TASK_TOOL_SLUGS = [
  "GOOGLETASKS_INSERT_TASK",
  "GOOGLETASKS_LIST_TASKS",
  "GOOGLETASKS_LIST_ALL_TASKS",
  "GOOGLETASKS_LIST_TASK_LISTS",
  "GOOGLETASKS_GET_TASK",
  "GOOGLETASKS_PATCH_TASK",
  "GOOGLETASKS_DELETE_TASK",
];

export const DOCS_TOOL_SLUGS = [
  "GOOGLEDOCS_CREATE_DOCUMENT",
  "GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN",
  "GOOGLEDOCS_SEARCH_DOCUMENTS",
  "GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT",
  "GOOGLEDOCS_GET_DOCUMENT_BY_ID",
  "GOOGLEDOCS_INSERT_TEXT_ACTION",
  "GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN",
  // Whole-doc delete is a Drive action (Docs API has no delete-document tool).
  "GOOGLEDRIVE_TRASH_FILE",
];

export const GITHUB_TOOL_SLUGS = [
  "GITHUB_GET_THE_AUTHENTICATED_USER",
  "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER",
  "GITHUB_GET_A_REPOSITORY",
  "GITHUB_CREATE_AN_ISSUE",
  "GITHUB_CREATE_AN_ISSUE_COMMENT",
  "GITHUB_CLOSE_ISSUE",
  "GITHUB_LIST_PULL_REQUESTS",
  "GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS",
  "GITHUB_LIST_REPOSITORY_WORKFLOWS",
  "GITHUB_LIST_WORKFLOW_RUNS_FOR_A_REPOSITORY",
  "GITHUB_LIST_WORKFLOW_RUNS_FOR_A_WORKFLOW",
  "GITHUB_GET_A_WORKFLOW_RUN",
  "GITHUB_LIST_JOBS_FOR_A_WORKFLOW_RUN",
  "GITHUB_DOWNLOAD_WORKFLOW_RUN_LOGS",
  "GITHUB_RE_RUN_FAILED_JOBS_FROM_A_WORKFLOW_RUN",
  "GITHUB_RE_RUN_A_WORKFLOW",
];

/** Gmail inbox read + compose/manage via Composio. */
export const GMAIL_TOOL_SLUGS = [
  "GMAIL_GET_PROFILE",
  "GMAIL_FETCH_EMAILS",
  "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
  "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
  "GMAIL_LIST_THREADS",
  "GMAIL_GET_ATTACHMENT",
  "GMAIL_LIST_LABELS",
  "GMAIL_SEND_EMAIL",
  "GMAIL_CREATE_EMAIL_DRAFT",
  "GMAIL_SEND_DRAFT",
  "GMAIL_UPDATE_DRAFT",
  "GMAIL_DELETE_DRAFT",
  "GMAIL_LIST_DRAFTS",
  "GMAIL_GET_DRAFT",
  "GMAIL_REPLY_TO_THREAD",
  "GMAIL_FORWARD_MESSAGE",
  "GMAIL_DELETE_MESSAGE",
  "GMAIL_MOVE_TO_TRASH",
  "GMAIL_MOVE_THREAD_TO_TRASH",
  "GMAIL_UNTRASH_MESSAGE",
  "GMAIL_BATCH_MODIFY_MESSAGES",
  "GMAIL_ADD_LABEL_TO_EMAIL",
  "GMAIL_MODIFY_THREAD_LABELS",
  "GMAIL_CREATE_LABEL",
];

export const DRIVE_TOOL_SLUGS = [
  "GOOGLEDRIVE_FIND_FILE",
  "GOOGLEDRIVE_GET_FILE_METADATA",
  "GOOGLEDRIVE_CREATE_FOLDER",
  "GOOGLEDRIVE_CREATE_FILE_FROM_TEXT",
  "GOOGLEDRIVE_COPY_FILE_ADVANCED",
  "GOOGLEDRIVE_MOVE_FILE",
  "GOOGLEDRIVE_TRASH_FILE",
  "GOOGLEDRIVE_UNTRASH_FILE",
  "GOOGLEDRIVE_CREATE_PERMISSION",
];

/** All unique Composio slugs Elio can execute today. */
export const ALL_TOOL_SLUGS = [
  ...new Set([
    ...CALENDAR_TOOL_SLUGS,
    ...TASK_TOOL_SLUGS,
    ...DOCS_TOOL_SLUGS,
    ...GITHUB_TOOL_SLUGS,
    ...GMAIL_TOOL_SLUGS,
    ...DRIVE_TOOL_SLUGS,
  ]),
];

/**
 * Build a registry with domain tools (normalize → validate → execute → success checks).
 * description / inputSchema start empty and may be hydrated from tools.get.
 * Drive registers after Docs so GOOGLEDRIVE_TRASH_FILE keeps drive success wrapping.
 */
export function createDefaultRegistry() {
  const registry = new ToolRegistry();

  registry.registerAll(buildCalendarTools(CALENDAR_TOOL_SLUGS));
  registry.registerAll(buildTasksTools(TASK_TOOL_SLUGS));
  registry.registerAll(buildDocsTools(DOCS_TOOL_SLUGS));
  registry.registerAll(buildGithubTools(GITHUB_TOOL_SLUGS));
  registry.registerAll(buildGmailTools(GMAIL_TOOL_SLUGS));
  registry.registerAll(buildDriveTools(DRIVE_TOOL_SLUGS));
  registry.registerAll(searchTools);
  registry.registerAll(accountTools);

  return registry;
}
