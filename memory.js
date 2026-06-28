import { MemoryClient } from "mem0ai";
import dotenv from "dotenv";

dotenv.config();

const API_KEY = process.env.MEM0_API_KEY;

if (!API_KEY) {
  throw new Error("Missing MEM0_API_KEY in .env");
}

const client = new MemoryClient({ apiKey: API_KEY });

// Send a full turn to Mem0. Mem0 decides what is worth remembering.
export async function saveConversation(chatId, userMessage, assistantReply) {
  const userId = String(chatId);

  const result = await client.add(
    [
      { role: "user", content: userMessage },
      { role: "assistant", content: assistantReply },
    ],
    { userId }
  );

  return result;
}

// Find memories that match a question (e.g. "What's my favourite food?").
export async function retrieveMemory(chatId, query) {
  const userId = String(chatId);

  const { results } = await client.search(query, {
    userId,
    topK: 5,
  });

  return results.map((item) => item.memory).filter(Boolean);
}
