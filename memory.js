import { MemoryClient } from "mem0ai";
import dotenv from "dotenv";

dotenv.config();

let client = null;

function getClient() {
  const apiKey = process.env.MEM0_API_KEY;
  if (!apiKey) return null;
  if (!client) {
    client = new MemoryClient({ apiKey });
  }
  return client;
}

export function isMemoryEnabled() {
  return Boolean(process.env.MEM0_API_KEY);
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

  return result;
}

// Find memories that match a question (e.g. "What's my favourite food?").
export async function retrieveMemory(chatId, query) {
  const mem = getClient();
  if (!mem) return [];

  const { results } = await mem.search(query, {
    userId: String(chatId),
    topK: 5,
  });

  return results.map((item) => item.memory).filter(Boolean);
}
