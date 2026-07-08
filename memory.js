import { MemoryClient } from "mem0ai";
import dotenv from "dotenv";
import { track } from "./lib/posthog.js";

dotenv.config();

let client = null;

function getMem0ApiKey() {
  return (
    process.env.MEM0_API_KEY ||
    process.env.MEM0_TEST_API_KEY ||
    process.env.MEM0_Test_API_KEY
  );
}

function getClient() {
  const apiKey = getMem0ApiKey();
  if (!apiKey) return null;
  if (!client) {
    client = new MemoryClient({ apiKey });
  }
  return client;
}

// Send a full turn to Mem0. Mem0 decides what is worth remembering.
export async function saveConversation(chatId, userMessage, assistantReply) {
  const mem = getClient();
  if (!mem) return null;

  const result = await mem.add(
    [
      { role: "user", content: userMessage },
      { role: "assistant", content: assistantReply },
    ],
    { userId: String(chatId) },
  );

  if (result) track("memory_saved", chatId);

  return result;
}

// Find memories that match a question (e.g. "What's my favourite food?").
export async function retrieveMemory(chatId, query) {
  const mem = getClient();
  if (!mem) return [];

  const { results } = await mem.search(query, {
    filters: { user_id: String(chatId) },
    topK: 5,
  });

  return (results || []).map((item) => item.memory).filter(Boolean);
}
