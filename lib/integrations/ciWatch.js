/**
 * Proactive CI watch: Composio GITHUB_WORKFLOW_RUN_CREATED (+ per-run state
 * triggers) → Elio webhook → Telegram alert on failure.
 */

import { composio } from "./composio.js";
import { listActiveConnectedAccount } from "./connectedAccounts.js";
import { hasActiveGithubConnection } from "./githubConnect.js";
import {
  loadCiWatchStore,
  pruneAlertedRuns,
  runAlertKey,
  saveCiWatchStore,
  watchKey,
} from "./ciWatchStore.js";
import { rememberGithubContext } from "../core/session.js";
import { toolExecutor } from "../tools/index.js";

export const CI_RUN_CREATED_TRIGGER = "GITHUB_WORKFLOW_RUN_CREATED";
export const CI_RUN_STATE_TRIGGER = "GITHUB_WORKFLOW_RUN_STATE_CHANGED_TRIGGER";

const MAX_RUN_TRIGGERS = 40;
const POLL_INTERVAL_MS = 45_000;
const POLL_MAX_ATTEMPTS = 40;

/** @type {((chatId: string|number, text: string, extra?: object) => Promise<void>) | null} */
let sendTelegram = null;

const localPollers = new Set();

export function setCiAlertSender(fn) {
  sendTelegram = typeof fn === "function" ? fn : null;
}

function parseRepoRef(text) {
  const raw = String(text || "").trim();
  const m = raw.match(
    /(?:github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
  );
  if (!m) return null;
  return { owner: m[1], repo: m[2].replace(/\.git$/i, "") };
}

export function parseWatchRepoArg(text) {
  return parseRepoRef(text);
}

export function getWebhookSecret() {
  if (process.env.COMPOSIO_WEBHOOK_SECRET?.trim()) {
    return process.env.COMPOSIO_WEBHOOK_SECRET.trim();
  }
  const store = loadCiWatchStore();
  return store.webhookSecret || null;
}

/**
 * Register Composio project webhook URL (once per deploy URL).
 * Persists returned secret into data/ when env secret is missing.
 */
export async function ensureComposioTriggerWebhook(publicBaseUrl) {
  if (!composio) {
    console.warn("ciWatch: Composio disabled — proactive CI alerts off");
    return null;
  }
  const base = String(publicBaseUrl || "").replace(/\/$/, "");
  if (!base) return null;
  const webhookUrl = `${base}/composio/triggers`;
  try {
    const sub = await composio.triggers.setWebhookSubscription({
      webhookUrl,
    });
    const secret = sub?.secret || sub?.webhookSecret || null;
    if (secret && !process.env.COMPOSIO_WEBHOOK_SECRET?.trim()) {
      const store = loadCiWatchStore();
      store.webhookSecret = secret;
      saveCiWatchStore(store);
      console.log(
        "ciWatch: stored Composio webhook secret in data/ci-watches.json (set COMPOSIO_WEBHOOK_SECRET in .env to pin it)",
      );
    }
    console.log(`ciWatch: Composio trigger webhook → ${webhookUrl}`);
    return sub;
  } catch (err) {
    console.error("ciWatch: setWebhookSubscription failed:", err.message);
    return null;
  }
}

export function listWatches(userId) {
  const uid = String(userId || "");
  const store = loadCiWatchStore();
  return store.watches.filter((w) => String(w.userId) === uid);
}

export async function startWatchingCi(userId, owner, repo) {
  const uid = String(userId || "").trim();
  const o = String(owner || "").trim();
  const r = String(repo || "").trim();
  if (!uid || !o || !r) {
    return { ok: false, error: "need owner/repo" };
  }
  if (!composio) return { ok: false, error: "composio not configured" };

  const linked = await hasActiveGithubConnection(uid);
  if (!linked) {
    return { ok: false, error: "github_not_connected" };
  }

  const account = await listActiveConnectedAccount(uid, "github");
  const key = watchKey(o, r);
  const store = loadCiWatchStore();
  const existing = store.watches.find(
    (w) => String(w.userId) === uid && watchKey(w.owner, w.repo) === key,
  );
  if (existing?.createdTriggerId) {
    return {
      ok: true,
      already: true,
      owner: existing.owner,
      repo: existing.repo,
    };
  }

  const trigger = await composio.triggers.create(uid, CI_RUN_CREATED_TRIGGER, {
    ...(account?.id ? { connectedAccountId: account.id } : {}),
    triggerConfig: {
      owner: o,
      repo: r,
      interval: 2,
    },
  });

  const triggerId = trigger?.triggerId || trigger?.id || trigger?.trigger_id;
  if (!triggerId) {
    return { ok: false, error: "trigger_create_failed" };
  }

  store.watches.push({
    userId: uid,
    owner: o,
    repo: r,
    createdTriggerId: triggerId,
    createdAt: new Date().toISOString(),
  });
  saveCiWatchStore(store);
  rememberGithubContext(uid, { owner: o, repo: r });

  return { ok: true, owner: o, repo: r, triggerId };
}

export async function stopWatchingCi(userId, owner, repo) {
  const uid = String(userId || "").trim();
  const key = watchKey(owner, repo);
  const store = loadCiWatchStore();
  const idx = store.watches.findIndex(
    (w) => String(w.userId) === uid && watchKey(w.owner, w.repo) === key,
  );
  if (idx < 0) return { ok: false, error: "not_watching" };

  const [watch] = store.watches.splice(idx, 1);
  if (composio && watch.createdTriggerId) {
    try {
      await composio.triggers.delete(watch.createdTriggerId);
    } catch (err) {
      console.error("ciWatch: delete created trigger:", err.message);
    }
  }

  // Drop per-run triggers for this watch.
  for (const [tid, meta] of Object.entries(store.runTriggers)) {
    if (
      String(meta.userId) === uid &&
      watchKey(meta.owner, meta.repo) === key
    ) {
      try {
        if (composio) await composio.triggers.delete(tid);
      } catch {
        // ignore
      }
      delete store.runTriggers[tid];
    }
  }

  saveCiWatchStore(store);
  return { ok: true, owner: watch.owner, repo: watch.repo };
}

async function createRunStateTrigger(userId, owner, repo, runId) {
  if (!composio || runId == null) return null;
  const uid = String(userId);
  const account = await listActiveConnectedAccount(uid, "github");
  const store = loadCiWatchStore();

  // Avoid duplicate state triggers for same run.
  for (const meta of Object.values(store.runTriggers)) {
    if (
      String(meta.userId) === uid &&
      watchKey(meta.owner, meta.repo) === watchKey(owner, repo) &&
      String(meta.runId) === String(runId)
    ) {
      return meta.triggerId || null;
    }
  }

  // Cap active per-run triggers.
  const runEntries = Object.entries(store.runTriggers);
  if (runEntries.length >= MAX_RUN_TRIGGERS) {
    const oldest = runEntries.sort(
      (a, b) =>
        new Date(a[1].createdAt || 0) - new Date(b[1].createdAt || 0),
    )[0];
    if (oldest) {
      try {
        await composio.triggers.delete(oldest[0]);
      } catch {
        // ignore
      }
      delete store.runTriggers[oldest[0]];
    }
  }

  try {
    const trigger = await composio.triggers.create(uid, CI_RUN_STATE_TRIGGER, {
      ...(account?.id ? { connectedAccountId: account.id } : {}),
      triggerConfig: {
        owner,
        repo,
        run_id: Number(runId),
        interval: 2,
      },
    });
    const triggerId = trigger?.triggerId || trigger?.id || trigger?.trigger_id;
    if (!triggerId) return null;
    store.runTriggers[triggerId] = {
      userId: uid,
      owner,
      repo,
      runId: Number(runId),
      triggerId,
      createdAt: new Date().toISOString(),
    };
    saveCiWatchStore(store);
    return triggerId;
  } catch (err) {
    console.error("ciWatch: state trigger create failed:", err.message);
    return null;
  }
}

async function deleteRunStateTrigger(triggerId) {
  if (!triggerId) return;
  const store = loadCiWatchStore();
  if (store.runTriggers[triggerId]) {
    delete store.runTriggers[triggerId];
    saveCiWatchStore(store);
  }
  if (!composio) return;
  try {
    await composio.triggers.delete(triggerId);
  } catch {
    // ignore
  }
}

function isFailedConclusion(conclusion) {
  const c = String(conclusion || "").toLowerCase();
  return c === "failure" || c === "timed_out" || c === "startup_failure";
}

function isTerminalStatus(status, conclusion) {
  if (String(status || "").toLowerCase() === "completed") return true;
  const c = String(conclusion || "").toLowerCase();
  return Boolean(c) && c !== "null" && c !== "undefined";
}

async function sendFailureAlert({
  userId,
  owner,
  repo,
  runId,
  name,
  branch,
  conclusion,
  htmlUrl,
}) {
  if (!sendTelegram) {
    console.warn("ciWatch: no Telegram sender configured");
    return;
  }
  const store = loadCiWatchStore();
  pruneAlertedRuns(store);
  const key = runAlertKey(owner, repo, runId);
  if (store.alertedRuns[key]) {
    saveCiWatchStore(store);
    return;
  }
  store.alertedRuns[key] = Date.now();
  saveCiWatchStore(store);

  rememberGithubContext(userId, { owner, repo, runId });

  const title = name || "workflow";
  const br = branch ? ` on ${branch}` : "";
  const link = htmlUrl ? `\n${htmlUrl}` : "";
  const text =
    `ci failed on ${owner}/${repo} — ${title}${br}` +
    `\nconclusion: ${conclusion || "failure"}` +
    link +
    `\nsay "rerun failed jobs" or tap below`;

  const callbackData = `cir:${owner}/${repo}:${runId}`.slice(0, 64);
  try {
    await sendTelegram(userId, text, {
      disable_web_page_preview: true,
      link_preview_options: { is_disabled: true },
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Rerun failed jobs", callback_data: callbackData },
            ...(htmlUrl
              ? [{ text: "Open run", url: htmlUrl }]
              : []),
          ],
        ],
      },
    });
  } catch (err) {
    console.error("ciWatch: telegram send failed:", err.message);
  }
}

function startLocalRunPoller({ userId, owner, repo, runId, htmlUrl, name, branch }) {
  const key = `${userId}:${watchKey(owner, repo)}:${runId}`;
  if (localPollers.has(key)) return;
  localPollers.add(key);

  let attempts = 0;
  const tick = async () => {
    attempts += 1;
    try {
      const data = await toolExecutor.execute(
        "GITHUB_GET_A_WORKFLOW_RUN",
        { owner, repo, run_id: Number(runId) },
        { userId },
      );
      const status = data?.status;
      const conclusion = data?.conclusion;
      if (isTerminalStatus(status, conclusion)) {
        localPollers.delete(key);
        if (isFailedConclusion(conclusion)) {
          await sendFailureAlert({
            userId,
            owner,
            repo,
            runId,
            name: data?.name || name,
            branch: data?.branch || branch,
            conclusion,
            htmlUrl: data?.html_url || htmlUrl,
          });
        }
        return;
      }
    } catch (err) {
      console.error("ciWatch: local poll failed:", err.message);
    }
    if (attempts >= POLL_MAX_ATTEMPTS) {
      localPollers.delete(key);
      return;
    }
    setTimeout(tick, POLL_INTERVAL_MS);
  };

  setTimeout(tick, POLL_INTERVAL_MS);
}

/**
 * Handle a normalized Composio trigger event.
 * @param {{ triggerSlug?: string, triggerId?: string, userId?: string, data?: object }} event
 */
export async function handleCiTriggerEvent(event) {
  const slug = event?.triggerSlug || event?.trigger_slug || "";
  const userId = String(event?.userId || event?.user_id || "").trim();
  const data = event?.data || event?.payload || {};
  if (!userId) return { handled: false, reason: "no_user" };

  const owner = data.owner || data.repository_owner;
  const repo = data.repo || data.repository_name || data.repository;
  const runId = data.run_id ?? data.runId ?? data.id;

  if (slug === CI_RUN_CREATED_TRIGGER) {
    if (!owner || !repo || runId == null) {
      return { handled: false, reason: "incomplete_created_payload" };
    }

    // Rare race: create payload already terminal + failed.
    if (
      isTerminalStatus(data.status, data.conclusion) &&
      isFailedConclusion(data.conclusion)
    ) {
      await sendFailureAlert({
        userId,
        owner,
        repo,
        runId,
        name: data.name || data.display_title,
        branch: data.head_branch,
        conclusion: data.conclusion,
        htmlUrl: data.html_url,
      });
      return { handled: true, kind: "created_already_failed" };
    }

    const stateId = await createRunStateTrigger(userId, owner, repo, runId);
    if (!stateId) {
      startLocalRunPoller({
        userId,
        owner,
        repo,
        runId,
        htmlUrl: data.html_url,
        name: data.name || data.display_title,
        branch: data.head_branch,
      });
      return { handled: true, kind: "created_local_poll" };
    }
    return { handled: true, kind: "created_state_trigger", stateId };
  }

  if (slug === CI_RUN_STATE_TRIGGER) {
    const triggerId = event?.triggerId || event?.trigger_id;
    const conclusion = data.conclusion;
    const status = data.status;
    if (
      isTerminalStatus(status, conclusion) &&
      isFailedConclusion(conclusion)
    ) {
      await sendFailureAlert({
        userId,
        owner: owner || loadCiWatchStore().runTriggers[triggerId]?.owner,
        repo: repo || loadCiWatchStore().runTriggers[triggerId]?.repo,
        runId: runId ?? loadCiWatchStore().runTriggers[triggerId]?.runId,
        name: data.name || data.display_title,
        branch: data.head_branch,
        conclusion,
        htmlUrl: data.html_url,
      });
    }
    if (isTerminalStatus(status, conclusion) && triggerId) {
      await deleteRunStateTrigger(triggerId);
    }
    return { handled: true, kind: "state_changed" };
  }

  return { handled: false, reason: "unhandled_slug", slug };
}

export async function rerunFailedJobsForAlert(userId, owner, repo, runId) {
  const uid = String(userId);
  rememberGithubContext(uid, { owner, repo, runId });
  return toolExecutor.execute(
    "GITHUB_RE_RUN_FAILED_JOBS_FROM_A_WORKFLOW_RUN",
    {
      owner,
      repo,
      run_id: Number(runId),
    },
    { userId: uid },
  );
}
