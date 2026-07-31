# elio

Telegram personal assistant: chat, remember context, and act through connected tools (Calendar, Tasks, Docs, Drive, GitHub, web search).

## Quick start

1. Copy `.env` with your keys (never commit secrets).
2. `npm install`
3. `node index.js`

Optional check: `node scripts/smoke-verify.mjs`

## How a message flows

```
Telegram → index.js
        → ConversationManager   (orchestrates one turn)
        → ContextBuilder        (summary + recent chats + memories)
        → Planner               (decides reply + which tools to call)
        → ToolExecutor          (runs tools from the registry)
        → MemoryManager         (saves useful facts)
        → Reply back to Telegram
```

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
- `domains/` — one file per product area (calendar, tasks, docs, …)

### `lib/llm/` — model provider

Swap or configure the LLM backend here. Call sites should use `getLLMProvider()`, not vendor APIs directly.

## Where to change what

| I want to… | Look in… |
|------------|----------|
| Change personality / tone | `brain/brain.md` |
| Change how a turn is handled | `lib/core/conversationManager.js` |
| Change tool choice / planning | `lib/core/planner.js` |
| Add a new tool | `lib/tools/domains/` + register in `createDefaultRegistry.js` |
| Fix OAuth / connect buttons | `lib/integrations/` + `commands.js` |
| Fix voice notes | `lib/services/voiceTranscribe.js` + `index.js` |
| Fix DB / history | `lib/services/supabase.js` |

## Rules of thumb

- **Don’t put OAuth next to the planner** — integrations stay in `integrations/`.
- **Don’t put API clients in `core/`** — DB, Mem0, STT, analytics stay in `services/`.
- **Tools are data + execute functions** — keep them in `lib/tools/`, not scattered in Connect files.
- **Behavior text lives in `brain/brain.md`**, not hardcoded in many places.
