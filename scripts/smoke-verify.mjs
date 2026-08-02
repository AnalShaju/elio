/**
 * Pre-production smoke checks (no Telegram, no mutating calendar/tasks).
 * Run: node scripts/smoke-verify.mjs
 */
import dotenv from "dotenv";
dotenv.config();

let failed = 0;
function ok(label, detail = "") {
  console.log(`✓ ${label}${detail ? ` — ${detail}` : ""}`);
}
function bad(label, err) {
  failed += 1;
  console.error(`✗ ${label} — ${err?.message || err}`);
}

const EXPECTED = {
  calendar: [
    "GOOGLECALENDAR_CREATE_EVENT",
    "GOOGLECALENDAR_QUICK_ADD",
    "GOOGLECALENDAR_FIND_EVENT",
    "GOOGLECALENDAR_EVENTS_LIST",
    "GOOGLECALENDAR_UPDATE_EVENT",
    "GOOGLECALENDAR_DELETE_EVENT",
    "GOOGLECALENDAR_FIND_FREE_SLOTS",
  ],
  tasks: [
    "GOOGLETASKS_INSERT_TASK",
    "GOOGLETASKS_LIST_TASKS",
    "GOOGLETASKS_LIST_ALL_TASKS",
    "GOOGLETASKS_LIST_TASK_LISTS",
    "GOOGLETASKS_GET_TASK",
    "GOOGLETASKS_PATCH_TASK",
    "GOOGLETASKS_DELETE_TASK",
  ],
  docs: [
    "GOOGLEDOCS_CREATE_DOCUMENT",
    "GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN",
    "GOOGLEDOCS_SEARCH_DOCUMENTS",
    "GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT",
    "GOOGLEDOCS_GET_DOCUMENT_BY_ID",
    "GOOGLEDOCS_INSERT_TEXT_ACTION",
    "GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN",
    "GOOGLEDRIVE_TRASH_FILE",
  ],
  drive: [
    "GOOGLEDRIVE_FIND_FILE",
    "GOOGLEDRIVE_GET_FILE_METADATA",
    "GOOGLEDRIVE_CREATE_FOLDER",
    "GOOGLEDRIVE_CREATE_FILE_FROM_TEXT",
    "GOOGLEDRIVE_COPY_FILE_ADVANCED",
    "GOOGLEDRIVE_MOVE_FILE",
    "GOOGLEDRIVE_TRASH_FILE",
    "GOOGLEDRIVE_UNTRASH_FILE",
    "GOOGLEDRIVE_CREATE_PERMISSION",
  ],
  github: [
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
  ],
  gmail: [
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
  ],
  search: ["web_search"],
  account: ["get_connected_account_info"],
};

async function main() {
  // 1) Module graph
  let tools, planner, llm, intentHints, memoryManager, contextBuilder, errors;
  try {
    tools = await import("../lib/tools/index.js");
    planner = await import("../lib/core/planner.js");
    llm = await import("../lib/services/llmReplies.js");
    intentHints = await import("../lib/core/intentHints.js");
    memoryManager = await import("../lib/core/memoryManager.js");
    contextBuilder = await import("../lib/core/contextBuilder.js");
    errors = await import("../lib/core/errors.js");
    await import("../lib/core/conversationManager.js");
    await import("../lib/services/search.js");
    await import("../commands.js");
    ok("module graph loads");
  } catch (err) {
    bad("module graph loads", err);
    process.exit(1);
  }

  // 2) Registry completeness
  const names = new Set(tools.defaultToolRegistry.names());
  const allExpected = [
    ...EXPECTED.calendar,
    ...EXPECTED.tasks,
    ...EXPECTED.docs,
    ...EXPECTED.drive,
    ...EXPECTED.github,
    ...EXPECTED.gmail,
    ...EXPECTED.search,
    ...EXPECTED.account,
  ];
  const uniqueExpected = [...new Set(allExpected)];
  const missing = uniqueExpected.filter((n) => !names.has(n));
  if (missing.length) bad("registry tools", `missing: ${missing.join(", ")}`);
  else ok("registry tools", `${names.size} registered (expected ≥ ${uniqueExpected.length})`);

  for (const name of uniqueExpected) {
    const t = tools.defaultToolRegistry.get(name);
    if (!t || typeof t.execute !== "function") {
      bad(`tool execute fn ${name}`, "missing execute");
    }
  }
  if (failed === 0) ok("every registered tool has execute()");

  // Unknown tool
  try {
    await tools.toolExecutor.execute("NOT_A_REAL_TOOL", {});
    bad("unknown tool throws", "did not throw");
  } catch (err) {
    if (/Unknown tool/.test(err.message)) ok("unknown tool throws");
    else bad("unknown tool throws", err);
  }

  // 3) Intent hints still exported via llm
  for (const fn of [
    "looksCalendarRelated",
    "looksTasksRelated",
    "looksDocsRelated",
    "looksDriveRelated",
    "looksGithubRelated",
    "looksGmailRelated",
  ]) {
    if (typeof llm[fn] !== "function" || typeof intentHints[fn] !== "function") {
      bad(`intent hint ${fn}`, "not a function");
    }
  }
  if (
    llm.looksCalendarRelated("schedule dentist tomorrow at 3") &&
    llm.looksTasksRelated("add a task to buy milk") &&
    !llm.looksCalendarRelated("hey what's up")
  ) {
    ok("intent hints smoke");
  } else {
    bad("intent hints smoke", "unexpected classification");
  }

  // Action confirmation gate
  try {
    const confirm = await import("../lib/core/actionConfirm.js");
    const mustConfirm = [
      "GMAIL_SEND_EMAIL",
      "GMAIL_REPLY_TO_THREAD",
      "GMAIL_FORWARD_MESSAGE",
      "GMAIL_BATCH_MODIFY_MESSAGES",
      "GOOGLECALENDAR_CREATE_EVENT",
      "GOOGLECALENDAR_DELETE_EVENT",
      "GITHUB_CREATE_AN_ISSUE",
      "GOOGLEDOCS_CREATE_DOCUMENT",
      "GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN",
      "GOOGLEDRIVE_TRASH_FILE",
    ];
    const mustSkip = [
      "GMAIL_FETCH_EMAILS",
      "GOOGLECALENDAR_EVENTS_LIST",
      "GITHUB_LIST_PULL_REQUESTS",
      "web_search",
      "get_connected_account_info",
    ];
    const okConfirm = mustConfirm.every((n) => confirm.requiresConfirmation(n));
    const okSkip = mustSkip.every((n) => !confirm.requiresConfirmation(n));
    const parseOk =
      confirm.parseConfirmReply("yes") === "yes" &&
      confirm.parseConfirmReply("Edit") === "edit" &&
      confirm.parseConfirmReply("cancel") === "cancel";
    const preview = confirm.buildActionPreview("GMAIL_SEND_EMAIL", {
      recipient_email: "john@example.com",
      subject: "Tomorrow's Meeting",
      body: "Hi John,\n\nSee you tomorrow.",
    });
    const previewOk =
      /john@example.com/i.test(preview) &&
      /yes/i.test(preview) &&
      /edit/i.test(preview) &&
      /cancel/i.test(preview);
    if (okConfirm && okSkip && parseOk && previewOk) {
      ok("action confirm gate");
    } else {
      bad(
        "action confirm gate",
        `confirm=${okConfirm} skip=${okSkip} parse=${parseOk} preview=${previewOk}`,
      );
    }
  } catch (err) {
    bad("action confirm gate", err);
  }

  // 4) NeedsConnectError shape
  try {
    const e = new errors.NeedsConnectError({
      integration: "calendar",
      pendingMessage: "add dentist",
      type: "calendar_needs_connect",
    });
    const d = e.toDecision();
    if (d.type === "calendar_needs_connect" && d.pendingMessage === "add dentist") {
      ok("NeedsConnectError.toDecision");
    } else bad("NeedsConnectError.toDecision", JSON.stringify(d));
  } catch (err) {
    bad("NeedsConnectError", err);
  }

  // 5) ContextBuilder prompt
  const prompt = contextBuilder.buildSystemPrompt("BASE", {
    userName: "Anal",
    timezone: "Asia/Kolkata",
    memories: ["likes coffee"],
    connectedIntegrations: { calendar: true, tasks: false },
  });
  if (
    prompt.includes("BASE") &&
    prompt.includes("Anal") &&
    prompt.includes("likes coffee") &&
    prompt.includes("calendar")
  ) {
    ok("ContextBuilder.buildSystemPrompt");
  } else {
    bad("ContextBuilder.buildSystemPrompt", "missing expected fields");
  }

  // 6) LLM provider
  const { getLLMProvider } = await import("../lib/llm/index.js");
  const provider = getLLMProvider();
  if (!provider.isConfigured()) {
    bad("LLM configured", "OPENROUTER_API_KEY missing");
  } else {
    try {
      const res = await provider.chat({
        messages: [
          { role: "system", content: "Reply with exactly: pong" },
          { role: "user", content: "ping" },
        ],
        maxTokens: 20,
        temperature: 0,
        timeoutMs: 30000,
      });
      const text = String(res.content || "").toLowerCase();
      if (text.includes("pong") || text.length > 0) {
        ok("LLM chat", `model=${provider.model} reply=${JSON.stringify(res.content).slice(0, 80)}`);
      } else {
        bad("LLM chat", "empty content");
      }
    } catch (err) {
      bad("LLM chat", err);
    }
  }

  // 7) web_search tool (Tavily)
  try {
    const out = await tools.toolExecutor.execute("web_search", {
      query: "current UTC date",
    });
    if (out?.results && String(out.results).length > 20) {
      ok("web_search tool", `${String(out.results).length} chars`);
    } else {
      bad("web_search tool", "empty results");
    }
  } catch (err) {
    bad("web_search tool", err);
  }

  // 8) Composio tools.get schemas (read-only)
  const { composio } = await import("../lib/integrations/composio.js");
  const smokeUserId = process.env.SMOKE_COMPOSIO_USER_ID || "smoke-verify-elio";
  if (!composio) {
    bad("Composio client", "not configured");
  } else {
    try {
      const slugs = tools.ALL_TOOL_SLUGS;
      const fetched = await composio.tools.get(String(smokeUserId), {
        tools: slugs,
      });
      const arr = Array.isArray(fetched) ? fetched : [];
      tools.defaultToolRegistry.hydrateFromOpenAITools(arr);
      const hydrated = tools.defaultToolRegistry
        .list()
        .filter((t) => t.name !== "web_search" && t.description)
        .length;
      ok(
        "Composio tools.get",
        `fetched=${arr.length} hydratedDescriptions=${hydrated}`,
      );
      if (arr.length === 0) {
        bad("Composio tools.get", "zero tools returned — check COMPOSIO_API_KEY / slugs");
      }
    } catch (err) {
      bad("Composio tools.get", err);
    }
  }

  // 9) Planner plain chat (no tools needed)
  try {
    const ctx = await contextBuilder.buildContext({
      chatId: "smoke-chat",
      query: "say hi in one short word",
      userName: "Smoke",
      composioUserId: null,
      conversation: { summary: null, recentMessages: [] },
      includeIntegrations: false,
    });
    const result = await planner.runPlanner({
      context: ctx,
      userMessage: "Reply with exactly one word: hello",
      history: [],
      composioUserId: null,
      trackingId: "smoke-chat",
    });
    if (result?.reply && typeof result.reply === "string") {
      ok("planner plain chat", JSON.stringify(result.reply).slice(0, 100));
    } else if (result?.needsConnect) {
      bad("planner plain chat", "unexpected needsConnect");
    } else {
      bad("planner plain chat", JSON.stringify(result));
    }
  } catch (err) {
    bad("planner plain chat", err);
  }

  // 10) Domain normalize guards (no network)
  try {
    await tools.toolExecutor.execute(
      "GOOGLECALENDAR_UPDATE_EVENT",
      { summary: "x" },
      { userId: "x", timezone: "Asia/Kolkata" },
    );
    bad("calendar update guard", "should require event_id");
  } catch (err) {
    if (/event_id/.test(err.message)) ok("calendar update guard");
    else bad("calendar update guard", err);
  }

  try {
    await tools.toolExecutor.execute(
      "GOOGLETASKS_DELETE_TASK",
      {},
      { userId: "x" },
    );
    bad("tasks delete guard", "should require task_id");
  } catch (err) {
    if (/task_id/.test(err.message)) ok("tasks delete guard");
    else bad("tasks delete guard", err);
  }

  // 11) decideMessage removed
  try {
    await llm.decideMessage();
    bad("decideMessage removed", "should throw");
  } catch (err) {
    if (/removed/.test(err.message)) ok("decideMessage removed");
    else bad("decideMessage removed", err);
  }

  // 12) Memory manager API
  if (
    typeof memoryManager.retrieveRelevantMemories === "function" &&
    typeof memoryManager.maybeSaveConversation === "function"
  ) {
    ok("MemoryManager API");
  } else {
    bad("MemoryManager API", "missing exports");
  }

  console.log("");
  if (failed) {
    console.error(`FAILED: ${failed} check(s)`);
    process.exit(1);
  }
  console.log("ALL SMOKE CHECKS PASSED");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
