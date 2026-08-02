/**
 * Intent hint helpers for OAuth pending-intent selection only.
 * Primary routing is owned by lib/planner.js.
 */

function historyLooksLikeDomain(history, patterns) {
  const recent = (Array.isArray(history) ? history : []).slice(-8);
  for (const msg of recent) {
    const c = String(msg?.content || "");
    if (!c.trim()) continue;
    if (patterns.some((p) => p.test(c))) return true;
  }
  return false;
}

const CALENDAR_HINTS = [
  // calendar + common misspelling "calender" / plurals
  /\bcalend[ae]rs?\b/i,
  /\bg-?cal\b/i,
  /\bmeetings?\b/i,
  // appointment + typo "appoinment"
  /\bappoin\w*ments?\b/i,
  /\bagenda\b/i,
  /\bschedul(?:e|ed|es|ing)\b/i,
  /\breschedul/i,
  /\bmy events?\b/i,
  /\b(?:add|create|put|book|cancel|move|delete|remove)\b[^.!?]{0,40}\bevents?\b/i,
  /\b(?:add|put|book|create).{0,80}\bcalend/i,
  /\bfree\s+(?:slot|slots|time)\b/i,
  /\bam i (?:free|busy)\b/i,
  /\bbook\s+(?:a|an|me)\b/i,
  /\bwhat(?:'?s| is| are).{0,40}\b(?:on|in|for)\b.{0,20}\b(?:my\s+)?(?:calen|agenda|schedule)/i,
  /\b(?:show|list|check|see)\b.{0,30}\b(?:calen|agenda|schedule|events?)\b/i,
  // "dentist friday 5pm" / "lunch tomorrow at 1" — day + clock time.
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun|tomorrow|today|tonight)\b.{0,40}\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i,
  /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b.{0,40}\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun|tomorrow|today)\b/i,
];

function looksCalendarFollowUp(text, history = []) {
  const t = String(text || "").trim();
  if (!t) return false;
  // "yes at 5am", "5.am at the factory", "move it to 5", bare time/location replies
  const followUpShape =
    /^(yes|yeah|yep|yup|ok|okay|sure)\b/i.test(t) ||
    /\b(?:move|change|update|reschedul|shift|delete|remove|cancel)\b/i.test(
      t,
    ) ||
    /\bat\s+\d{1,2}/i.test(t) ||
    /\b\d{1,2}\s*[.:]?\s*(?:am|pm)\b/i.test(t) ||
    /\blocation\b/i.test(t) ||
    /\b(?:make it|put it|set it)\b/i.test(t);
  if (!followUpShape) return false;
  return historyLooksLikeDomain(history, [
    /\bcalend[ae]r\b/i,
    /\balready on your calendar\b/i,
    /\b(?:added|moved|scheduled|booked)\b/i,
    /\b(?:event|meeting|appointment)\b/i,
    /\b(?:am|pm)\b/i,
    /\baug\b|\bjan\b|\bfeb\b|\bmar\b|\bapr\b|\bjun\b|\bjul\b|\bsep\b|\boct\b|\bnov\b|\bdec\b/i,
  ]);
}

export function looksCalendarRelated(text, history = []) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;
  if (CALENDAR_HINTS.some((pattern) => pattern.test(trimmed))) return true;
  return looksCalendarFollowUp(trimmed, history);
}

const TASK_HINTS = [
  /\btasks?\b/i,
  /\btodos?\b/i,
  /\bto-?dos?\b/i,
  /\bto do\b/i,
  /\bchecklist\b/i,
  /\bgoogle tasks?\b/i,
  // "remind me the day before" → Google Tasks (no separate reminder system).
  /\bremind(?:ers?|ing|ed)?\b/i,
  /\bremind me\b/i,
  // Flexible: "add milk to my todo/task/list/stuff" — any "add X to/on my Y"
  /\b(?:add|put|create)\s+.+\s+(?:to|on)\s+my\s+\w+/i,
  /\b(?:mark|complete|finish|check off).{0,40}\b(?:as\s+)?(?:done|complete|completed)\b/i,
  /\b(?:delete|remove|clear).{0,40}\b(?:tasks?|todos?|to-?dos?|items?)\b/i,
  /\bwhat(?:'?s| is| are).{0,40}\b(?:on|in|for)\b.{0,20}\b(?:my\s+)?(?:tasks?|todos?|to-?dos?|list|checklist)\b/i,
  /\b(?:show|list|check|see)\b.{0,30}\b(?:my\s+)?(?:tasks?|todos?|to-?dos?|list|checklist)\b/i,
];

function looksTasksFollowUp(text, history = []) {
  const t = String(text || "").trim();
  if (!t) return false;
  const followUpShape =
    /^(yes|yeah|yep|yup|ok|okay|sure)\b/i.test(t) ||
    /\b(?:mark|complete|finish|delete|remove|update|change)\b/i.test(t) ||
    /\b(?:done|finished)\b/i.test(t);
  if (!followUpShape) return false;
  return historyLooksLikeDomain(history, [
    /\btasks?\b/i,
    /\btodos?\b/i,
    /\bto-?dos?\b/i,
    /\bremind\b/i,
    /\badded .+ to your tasks\b/i,
  ]);
}

export function looksTasksRelated(text, history = []) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;
  // Pure calendar phrases stay on the calendar path — unless they also ask
  // to be reminded / have a task side.
  if (
    /\b(calend[ae]r|appoin\w*ment|meeting|g-?cal)\b/i.test(trimmed) &&
    !/\b(task|todo|to-?do|to do|list|checklist|remind)\b/i.test(trimmed)
  ) {
    return false;
  }
  // Don't treat "add X to my contacts" as a tasks ask.
  if (
    /\b(contacts?|phone\s*book|address\s*book)\b/i.test(trimmed) &&
    !/\b(task|todo|to-?do|to do|checklist)\b/i.test(trimmed)
  ) {
    return false;
  }
  // Docs create/edit with "tasks" only as the topic ("create a doc about my tasks")
  // must stay on Docs — unless they also clearly ask to add/manage a task.
  const looksLikeDocsAction =
    /\b(google\s*docs?|documents?)\b/i.test(trimmed) ||
    /\b(?:create|make|write|start|update|edit|delete|remove|trash|find|search|open|read)\b.{0,40}\bdocs?\b/i.test(
      trimmed,
    );
  const looksLikeTasksAction =
    // Require task/todo as the direct object: "add a task", "create todo"
    // — not "create a doc about my tasks".
    /\b(?:add|create|make|new)\s+(?:a\s+|an\s+|new\s+|google\s+)*(?:tasks?|todos?|to-?dos?)\b/i.test(
      trimmed,
    ) ||
    /\b(?:add|put|create)\b.+\b(?:to|on)\s+(?:my\s+)?(?:tasks?|todos?|to-?dos?|checklist)\b/i.test(
      trimmed,
    ) ||
    /\b(?:mark|complete|finish|delete|remove|list|show|check|see)\b.{0,40}\b(?:tasks?|todos?|to-?dos?|checklist)\b/i.test(
      trimmed,
    ) ||
    /\bwhat(?:'?s| is| are).{0,40}\b(?:on|in|for)\b.{0,20}\b(?:my\s+)?(?:tasks?|todos?|to-?dos?|list|checklist)\b/i.test(
      trimmed,
    );
  if (looksLikeDocsAction && !looksLikeTasksAction) {
    return false;
  }
  // "add this to my doc" should not hit the flexible tasks pattern.
  if (
    /\b(?:add|put|write|append)\b.+\b(?:to|on|in)\s+(?:my\s+)?docs?\b/i.test(
      trimmed,
    ) &&
    !/\b(task|todo|to-?do|checklist|remind)\b/i.test(trimmed)
  ) {
    return false;
  }
  if (TASK_HINTS.some((pattern) => pattern.test(trimmed))) return true;
  return looksTasksFollowUp(trimmed, history);
}

const DOCS_HINTS = [
  /\bgoogle\s*docs?\b/i,
  /\bdocuments?\b/i,
  /\b(?:create|make|write|start)\b.{0,30}\b(?:a\s+)?(?:new\s+)?(?:google\s*)?docs?\b/i,
  /\b(?:create|make|write|start)\b.{0,30}\b(?:a\s+)?(?:new\s+)?documents?\b/i,
  /\b(?:add|put|write|append)\b.+\b(?:to|on|in)\s+(?:my\s+)?(?:google\s*)?docs?\b/i,
  /\b(?:find|search|open|read|show|get)\b.{0,40}\b(?:google\s*)?docs?\b/i,
  /\b(?:find|search|open|read|show|get)\b.{0,40}\bdocuments?\b/i,
  /\bwhat(?:'?s| is)\b.{0,30}\b(?:in|on)\b.{0,20}\b(?:my\s+)?(?:google\s*)?docs?\b/i,
  /\b(?:delete|remove|trash)\b.{0,40}\b(?:google\s*)?docs?\b/i,
  /\b(?:delete|remove|trash)\b.{0,40}\bdocuments?\b/i,
];

function looksDocsDeleteRelated(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;
  return (
    /\b(?:delete|remove|trash)\b.{0,50}\b(?:google\s*)?docs?\b/i.test(
      trimmed,
    ) ||
    /\b(?:delete|remove|trash)\b.{0,50}\bdocuments?\b/i.test(trimmed) ||
    /\b(?:delete|remove|trash)\b.{0,40}\b(?:that|the|my)\b.{0,20}\bdocs?\b/i.test(
      trimmed,
    )
  );
}

function looksDocsFollowUp(text, history = []) {
  const t = String(text || "").trim();
  if (!t) return false;
  const followUpShape =
    /^(yes|yeah|yep|yup|ok|okay|sure)\b/i.test(t) ||
    /\b(?:delete|remove|trash|update|edit|append|add)\b/i.test(t) ||
    /\b(?:that|the|this)\s+docs?\b/i.test(t);
  if (!followUpShape) return false;
  return historyLooksLikeDomain(history, [
    /\b(?:google\s*)?docs?\b/i,
    /\bdocuments?\b/i,
    /\bcreated .+ in your google docs\b/i,
    /\bsaved —\b/i,
  ]);
}

export function looksDocsRelated(text, history = []) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;

  // Bare "docs" slang without create/write/google/document intent — skip.
  if (
    /\bdocs?\b/i.test(trimmed) &&
    !/\b(google\s*docs?|documents?|create|make|write|start|add|put|append|find|search|open|read|show|get|delete|remove|trash)\b/i.test(
      trimmed,
    )
  ) {
    return false;
  }

  if (
    /\b(calend[ae]r|appoin\w*ment|meeting|g-?cal)\b/i.test(trimmed) &&
    !/\b(google\s*docs?|documents?)\b/i.test(trimmed)
  ) {
    return false;
  }
  if (
    /\b(task|todo|to-?do|checklist)\b/i.test(trimmed) &&
    !/\b(google\s*docs?|documents?)\b/i.test(trimmed) &&
    // "create a doc … and add a task" is still docs-related (task word alone
    // must not wipe the docs intent).
    !/\b(?:create|make|write|start|update|edit|delete|remove|trash|find|search|open|read)\b.{0,40}\bdocs?\b/i.test(
      trimmed,
    )
  ) {
    return false;
  }

  if (DOCS_HINTS.some((pattern) => pattern.test(trimmed))) return true;
  return looksDocsFollowUp(trimmed, history);
}

const GITHUB_HINTS = [
  /\bgithub\b/i,
  /\brepos?(?:itory|itories)?\b/i,
  /\bpull\s*requests?\b/i,
  /\bprs?\b/i,
  /\b(?:create|open|file)\b.{0,30}\bissues?\b.{0,40}\b(?:on|in|for)\b/i,
  /\b(?:create|open|file)\b.{0,20}\b(?:a\s+)?(?:github\s+)?issues?\b/i,
  /\b(?:close|comment on)\b.{0,30}\bissues?\b/i,
  /\b(?:list|show|see|check|find|search)\b.{0,30}\b(?:my\s+)?(?:github\s+)?(?:repos?|issues?|prs?|pull\s*requests?)\b/i,
  /\bwhat(?:'?s| are)\b.{0,30}\b(?:my\s+)?(?:github\s+)?(?:repos?|issues?|prs?)\b/i,
  // CI / Actions — require github/actions/workflow/ci context, not bare "action"
  /\bgithub\s+actions?\b/i,
  /\bworkflows?\b/i,
  /\bci\b/i,
  /\b(?:workflow|ci)\s*runs?\b/i,
  /\b(?:re-?run|rerun)\b/i,
  /\b(?:failed|failing)\b.{0,40}\b(?:ci|build|workflow|job|actions?|pipeline)\b/i,
  /\b(?:ci|build|workflow|pipeline)\b.{0,40}\b(?:fail(?:ed|ing)?|broke|red)\b/i,
  /\b(?:show|check|get|see|why)\b.{0,40}\b(?:logs?|ci|workflow|build)\b/i,
];

function looksGithubFollowUp(text, history = []) {
  const t = String(text || "").trim();
  if (!t) return false;
  const followUpShape =
    /^(yes|yeah|yep|yup|ok|okay|sure)\b/i.test(t) ||
    /\b(?:close|comment|delete|update|re-?run|rerun)\b/i.test(t) ||
    /\b(?:that|the|this)\s+(?:issue|pr|pull|run|workflow|job|build)\b/i.test(t);
  if (!followUpShape) return false;
  return historyLooksLikeDomain(history, [
    /\bgithub\b/i,
    /\brepos?(?:itory|itories)?\b/i,
    /\bissue\b/i,
    /\bpull\s*request\b/i,
    /\bopened issue\b/i,
    /\b(?:ci|workflow|actions?|build)\b/i,
  ]);
}

export function looksGithubRelated(text, history = []) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;

  // Emotional "i have issues" / bare feelings — not GitHub.
  if (
    /\b(?:i have|having|personal|mental health)\b.{0,20}\bissues?\b/i.test(
      trimmed,
    ) &&
    !/\b(github|repo|repository|pr|pull)\b/i.test(trimmed)
  ) {
    return false;
  }

  if (
    /\b(calend[ae]r|appoin\w*ment|meeting|g-?cal)\b/i.test(trimmed) &&
    !/\b(github|repo|repository|pr|pull\s*request)\b/i.test(trimmed)
  ) {
    return false;
  }
  if (
    /\b(task|todo|to-?do|checklist)\b/i.test(trimmed) &&
    !/\b(github|repo|repository|pr|pull\s*request)\b/i.test(trimmed)
  ) {
    return false;
  }
  if (
    /\b(google\s*docs?|documents?)\b/i.test(trimmed) &&
    !/\b(github|repo|repository)\b/i.test(trimmed)
  ) {
    return false;
  }

  // Bare "issue" without github/repo/PR context — skip.
  if (
    /\bissues?\b/i.test(trimmed) &&
    !/\b(github|repo|repository|pr|pull|create|open|file|close|comment)\b/i.test(
      trimmed,
    )
  ) {
    return false;
  }

  if (GITHUB_HINTS.some((pattern) => pattern.test(trimmed))) return true;
  return looksGithubFollowUp(trimmed, history);
}

const DRIVE_HINTS = [
  /\bgoogle\s*drive\b/i,
  /\bmy\s*drive\b/i,
  // "find my resume in drive" / "save this to drive" — catch drive as destination/source.
  /\b(?:in|on|from|to|into)\s+(?:my\s+)?(?:google\s*)?drive\b/i,
  /\b(?:create|make|new)\b.{0,30}\bfolder\b/i,
  /\b(?:create|make|new|save)\b.{0,40}\b(?:text\s+)?(?:file|note)\b.{0,40}\bdrive\b/i,
  /\b(?:move|copy)\b.{0,40}\b(?:file|folder)\b/i,
  /\bshare\b.{0,40}\b(?:file|folder)\b/i,
  /\b(?:share|permission|access)\b.{0,40}\bwith\b.{0,40}\S+@\S+/i,
  // "trash" is Drive-specific; plain "delete file" needs drive context.
  /\btrash\b.{0,40}\b(?:file|folder)\b/i,
  /\b(?:file|folder)\b.{0,40}\btrash\b/i,
  /\b(?:delete|remove)\b.{0,40}\b(?:file|folder)\b.{0,40}\bdrive\b/i,
  /\b(?:delete|remove)\b.{0,40}\bdrive\b.{0,40}\b(?:file|folder)\b/i,
  /\b(?:restore|recover|untrash)\b.{0,40}\b(?:file|folder|trash)\b/i,
  /\b(?:find|search|list|show)\b.{0,40}\b(?:my\s+)?(?:google\s*)?drive\b/i,
  /\b(?:find|search|list|show)\b.{0,40}\b(?:files?|folders?)\b.{0,40}\bdrive\b/i,
  /\b(?:find|search|list|show)\b.{0,40}\bdrive\b.{0,40}\b(?:files?|folders?)\b/i,
  /\bwhat files?\b.{0,40}\bin my drive\b/i,
  /\blink (?:to|for)\b.{0,30}\b(?:file|folder)\b.{0,30}\bdrive\b/i,
];

function looksDriveFollowUp(text, history = []) {
  const t = String(text || "").trim();
  if (!t) return false;
  const followUpShape =
    /^(yes|yeah|yep|yup|ok|okay|sure)\b/i.test(t) ||
    /\b(?:move|copy|share|trash|delete|remove|restore|rename)\b/i.test(t) ||
    /\b(?:that|the|this)\s+(?:file|folder)\b/i.test(t);
  if (!followUpShape) return false;
  return historyLooksLikeDomain(history, [
    /\b(?:google\s*)?drive\b/i,
    /\bfolder\b/i,
    /\bfile\b/i,
    /\bcreated the .+ folder\b/i,
    /\bsaved .+ to your drive\b/i,
  ]);
}

export function looksDriveRelated(text, history = []) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;

  if (
    /\b(calend[ae]r|appoin\w*ment|meeting|g-?cal)\b/i.test(trimmed) &&
    !/\b(drive|folder)\b/i.test(trimmed)
  ) {
    return false;
  }
  if (
    /\b(task|todo|to-?do|checklist)\b/i.test(trimmed) &&
    !/\b(drive|folder)\b/i.test(trimmed)
  ) {
    return false;
  }
  if (
    /\b(github|repo|repository|pull\s*requests?|prs?)\b/i.test(trimmed) &&
    !/\b(drive|folder)\b/i.test(trimmed)
  ) {
    return false;
  }
  // Bare "document(s)" / google docs belongs to the Docs flow.
  if (
    /\b(google\s*docs?|documents?)\b/i.test(trimmed) &&
    !/\b(drive|folder)\b/i.test(trimmed)
  ) {
    return false;
  }

  if (DRIVE_HINTS.some((pattern) => pattern.test(trimmed))) return true;
  return looksDriveFollowUp(trimmed, history);
}

const GMAIL_HINTS = [
  /\bgmail\b/i,
  /\binbox\b/i,
  /\bunread\b.{0,40}\b(?:emails?|mails?|messages?)\b/i,
  /\b(?:emails?|mails?|messages?)\b.{0,40}\bunread\b/i,
  /\b(?:summarize|summary|read|check|show|list|find|search)\b.{0,40}\b(?:emails?|mails?|inbox|threads?)\b/i,
  /\b(?:emails?|mails?)\b.{0,40}\b(?:from|about|regarding|subject)\b/i,
  /\b(?:send|compose|draft|reply|forward|archive|star|unstar|delete|trash)\b.{0,50}\b(?:emails?|mails?|messages?|inbox|thread)\b/i,
  /\b(?:emails?|mails?|messages?)\b.{0,40}\b(?:send|compose|draft|reply|forward|archive|star|delete)\b/i,
  /\breply(?:\s+all)?\b.{0,40}\b(?:email|mail|thread|message|github|vercel)\b/i,
  /\bforward\b.{0,40}\b(?:this|that|the)\b.{0,20}\b(?:email|mail|message)\b/i,
  /\bmark\b.{0,30}\b(?:as\s+)?(?:read|unread)\b/i,
  /\b(?:emails?|mails?)\b.{0,40}\b(?:vercel|github|google)\b/i,
  /\b(?:vercel|github)\b.{0,40}\b(?:emails?|mails?|notifications?)\b/i,
  /\bmeeting invitation\b/i,
  /\bemail thread\b/i,
  /\battachment\b.{0,40}\b(?:email|mail|gmail)\b/i,
  /\b(?:email|mail|gmail)\b.{0,40}\battachment\b/i,
];

function looksGmailFollowUp(text, history = []) {
  const t = String(text || "").trim();
  if (!t) return false;
  const followUpShape =
    /^(yes|yeah|yep|yup|ok|okay|sure)\b/i.test(t) ||
    /\b(?:reply|forward|archive|delete|star|draft|send)\b/i.test(t) ||
    /\b(?:that|the|this)\s+(?:email|mail|message|thread)\b/i.test(t);
  if (!followUpShape) return false;
  return historyLooksLikeDomain(history, [
    /\bgmail\b/i,
    /\binbox\b/i,
    /\b(?:email|mail|message|thread)\b/i,
    /\bunread\b/i,
  ]);
}

export function looksGmailRelated(text, history = []) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;

  // "which gmail/account" is account-info, still gmail-adjacent.
  if (/\b(which|what)\b.{0,40}\b(gmail|e-?mail|account)\b/i.test(trimmed)) {
    return true;
  }

  // Pure calendar scheduling without mail language → calendar.
  // Keep "meeting invitation … add to calendar" as gmail (invite lives in inbox).
  if (
    /\b(calend[ae]r|schedule|book a (?:call|meeting))\b/i.test(trimmed) &&
    !/\b(email|mail|gmail|inbox|unread|invitation|invite)\b/i.test(trimmed)
  ) {
    return false;
  }

  if (GMAIL_HINTS.some((pattern) => pattern.test(trimmed))) return true;
  return looksGmailFollowUp(trimmed, history);
}
