# elio

Telegram **personal assistant** — chat, remember context, and act through connected tools: **Google Docs**, **Google Drive**, **Gmail**, **GitHub**, plus Calendar/Tasks and web search.

## Quick start

1. Copy `.env` with your keys (never commit secrets).
2. `npm install`
3. `node index.js`

Optional check: `node scripts/smoke-verify.mjs`

### Google Docs (Composio)

1. Optional: set `COMPOSIO_GOOGLEDOCS_AUTH_CONFIG_ID` in `.env` (otherwise Elio reuses/creates a Docs OAuth auth config)
2. `/connect_docs` — link Google Docs
3. Ask naturally: “create a doc about the meeting”, “find my project plan doc”, “update that doc with the new date”

Whole-document delete uses Drive trash (`GOOGLEDRIVE_TRASH_FILE`) — connect Drive when deleting docs.

### Google Drive (Composio)

1. Optional: set `COMPOSIO_GOOGLEDRIVE_AUTH_CONFIG_ID` in `.env`
2. `/connect_drive` — link Google Drive
3. Ask naturally: “find my resume in drive”, “create a folder for invoices”, “share that file with …”

### Gmail (Composio)

1. Optional: set `COMPOSIO_GMAIL_AUTH_CONFIG_ID` in `.env` (otherwise Elio reuses/creates a Gmail OAuth auth config)
2. `/connect_gmail` — link your Google account for inbox access
3. Ask naturally: “summarize my unread emails”, “find emails from Vercel this week”, “draft an email to the team…”, “reply to the latest GitHub email…”

Gmail tools cover fetch/search/threads/attachments, send/draft/reply/forward, and archive/star/label/trash. Multi-step asks (email → calendar, email → GitHub issue, email → Google Doc) go through the workflow engine.

### GitHub

1. `/connect_github` — link GitHub for repos, issues, PRs, Actions/CI
2. Optional proactive CI: `/watch_ci owner/repo` (needs public `WEBHOOK_URL`)

### Proactive CI alerts

1. Connect GitHub: `/connect_github`
2. Watch a repo: `/watch_ci owner/repo`
3. Keep `WEBHOOK_URL` public (same ngrok/domain as Telegram)
4. Optional: set `COMPOSIO_WEBHOOK_SECRET` in `.env` (otherwise Elio stores the secret under `data/`)

When a watched workflow fails, Elio DMs you with a **Rerun failed jobs** button.

## How a message flows

```
Telegram → index.js
        → ConversationManager   (orchestrates one turn)
        → ContextBuilder        (summary + recent chats + memories)
        → Workflow (optional)   (multi-tool plans across integrations)
           or Planner           (simple / single-domain asks)
        → ToolExecutor          (runs tools from the registry)
        → MemoryManager         (saves useful facts)
        → Reply back to Telegram
```

Multi-step asks (e.g. “research X and create a Google Doc”, “compare my PR with the API docs in Drive”) go through `lib/core/workflow/`: detect → plan ordered tools → execute with shared results → one natural reply. Failures stop the chain with a clear message; missing connects still open the Connect button.

Mutating actions (send email, create events/issues, delete/archive, create/update docs or drive files, rerun CI, …) pause for a plain preview and **yes / edit / cancel** (`lib/core/actionConfirm.js`). Read-only search/list/fetch tools run immediately.

## Folder map (start here)

```
elio/
├── index.js              # App entry: Telegram webhook + Express
├── commands.js           # /help, /about, /connect_* commands
├── brain/
│   └── brain.md          # Personality + behavior (single source of truth)
├── lib/
│   ├── core/             # Brain of the bot (message pipeline)
│   ├── integrations/     # OAuth / Composio connect helpers
│   ├── services/         # External APIs (DB, Mem0, STT, analytics, LLM replies)
│   ├── llm/              # LLM provider (OpenRouter today)
│   └── tools/            # Tool registry + domain tools (calendar, tasks, …)
└── scripts/
    └── smoke-verify.mjs  # Safe pre-flight checks
```

### `lib/core/` — message pipeline

| File | Role |
|------|------|
| `conversationManager.js` | Runs one user turn end-to-end |
| `planner.js` | Asks the LLM what to say / which tools to use |
| `contextBuilder.js` | Builds the prompt context |
| `memoryManager.js` | Short-term + long-term memory glue |
| `taskManager.js` | Multi-step task state |
| `session.js` | Per-user session helpers |
| `chatActions.js` | Telegram “typing…” pulse |
| `context.js` | Conversation summary rolling window |
| `intentHints.js` | Light keyword hints for routing |
| `actionConfirm.js` | Preview + yes/edit/cancel for mutating tools |
| `errors.js` | Shared errors (e.g. needs connect) |
| `constants.js` | Shared limits (context window sizes, etc.) |

### `lib/integrations/` — connect Google / GitHub

`*Connect.js` files start OAuth. `composio.js` is the Composio client. `connectedAccounts.js` checks / lists linked accounts.

### `lib/services/` — outside world

| File | Role |
|------|------|
| `supabase.js` | Users + message history |
| `memory.js` | Mem0 long-term memory |
| `search.js` | Tavily web search |
| `voiceTranscribe.js` | Groq Whisper (voice → text) |
| `llmReplies.js` | Reply helpers, summaries, phrasing |
| `posthog.js` | Analytics |

### `lib/tools/` — what the planner can call

- `registry.js` / `executor.js` — register and run tools
- `domains/` — one file per product area (calendar, tasks, docs, drive, gmail, …)

### `lib/llm/` — model provider

Swap or configure the LLM backend here. Call sites should use `getLLMProvider()`, not vendor APIs directly.

## Where to change what

| I want to… | Look in… |
|------------|----------|
| Change personality / tone | `brain/brain.md` |
| Change how a turn is handled | `lib/core/conversationManager.js` |
| Change tool choice / planning | `lib/core/planner.js` |
| Multi-step cross-app workflows | `lib/core/workflow/` |
| Add a new tool | `lib/tools/domains/` + register in `createDefaultRegistry.js` |
| Deepen GitHub / CI | `lib/tools/domains/github.js` + `GITHUB_TOOL_SLUGS` |
| Deepen Gmail | `lib/tools/domains/gmail.js` + `GMAIL_TOOL_SLUGS` |
| Deepen Docs / Drive | `lib/tools/domains/docs.js` / `drive.js` + slug lists |
| Fix OAuth / connect buttons | `lib/integrations/` + `commands.js` |
| Fix voice notes | `lib/services/voiceTranscribe.js` + `index.js` |
| Fix DB / history | `lib/services/supabase.js` |

## Rules of thumb

- **Don’t put OAuth next to the planner** — integrations stay in `integrations/`.
- **Don’t put API clients in `core/`** — DB, Mem0, STT, analytics stay in `services/`.
- **Tools are data + execute functions** — keep them in `lib/tools/`, not scattered in Connect files.
- **Behavior text lives in `brain/brain.md`**, not hardcoded in many places.
