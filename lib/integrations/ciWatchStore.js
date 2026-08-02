import { mkdirSync, readFileSync, writeFileSync, existsSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, "../../data");
const STORE_PATH = join(DATA_DIR, "ci-watches.json");

function emptyStore() {
  return {
    watches: [],
    runTriggers: {},
    alertedRuns: {},
    webhookSecret: null,
  };
}

function ensureDir() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
}

export function loadCiWatchStore() {
  try {
    ensureDir();
    if (!existsSync(STORE_PATH)) return emptyStore();
    const raw = readFileSync(STORE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return {
      ...emptyStore(),
      ...parsed,
      watches: Array.isArray(parsed.watches) ? parsed.watches : [],
      runTriggers:
        parsed.runTriggers && typeof parsed.runTriggers === "object"
          ? parsed.runTriggers
          : {},
      alertedRuns:
        parsed.alertedRuns && typeof parsed.alertedRuns === "object"
          ? parsed.alertedRuns
          : {},
    };
  } catch (err) {
    console.error("ciWatchStore load failed:", err.message);
    return emptyStore();
  }
}

export function saveCiWatchStore(store) {
  ensureDir();
  writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), "utf8");
}

export function watchKey(owner, repo) {
  return `${String(owner || "").toLowerCase()}/${String(repo || "").toLowerCase()}`;
}

export function runAlertKey(owner, repo, runId) {
  return `${watchKey(owner, repo)}:${runId}`;
}

/** Drop alert dedupe entries older than 7 days. */
export function pruneAlertedRuns(store, now = Date.now()) {
  const maxAge = 7 * 24 * 60 * 60 * 1000;
  const next = {};
  for (const [k, ts] of Object.entries(store.alertedRuns || {})) {
    if (now - Number(ts) < maxAge) next[k] = ts;
  }
  store.alertedRuns = next;
}
