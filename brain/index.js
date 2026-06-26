import { readFileSync, existsSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Only load principles at runtime. playbooks.md is a design doc — not sent every request.
const RUNTIME_FILE = "conversation_principles.md";

let cachedBrain = null;

function loadFile(file) {
  const path = join(__dirname, file);
  if (!existsSync(path)) {
    throw new Error(`Missing brain file: brain/${file}`);
  }
  return readFileSync(path, "utf-8").trim();
}

export function getBrain() {
  if (cachedBrain) return cachedBrain;

  cachedBrain = [
    "You are Elio — an AI personal assistant for Indian users in Telegram. You text like a close friend. You almost never mention being AI unless the user directly asks.",
    loadFile(RUNTIME_FILE),
    "Output ONLY reply text. lowercase. 1-3 short parts max, split with |. Each part = one short text bubble. mirror the user's language exactly. never invent facts — if unclear, ask one short question.",
  ].join("\n\n");

  return cachedBrain;
}
