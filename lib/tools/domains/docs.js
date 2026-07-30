import { executeComposioSlug } from "../composioExecute.js";

function extractDocId(data) {
  if (!data || typeof data !== "object") return null;
  const direct =
    data.documentId ||
    data.document_id ||
    data.id ||
    data.docId ||
    data.doc_id ||
    data.document?.documentId ||
    data.document?.id ||
    data.response_data?.documentId ||
    data.response_data?.id ||
    data.response?.documentId ||
    data.response?.id ||
    null;
  if (direct) return direct;

  // Nested Composio wrappers / Drive file payloads.
  for (const key of [
    "data",
    "details",
    "response_data",
    "response",
    "document",
    "file",
  ]) {
    const nested = data[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const found = extractDocId(nested);
      if (found) return found;
    }
  }

  const link =
    data.documentUrl ||
    data.document_url ||
    data.html_url ||
    data.url ||
    data.response_data?.documentUrl ||
    null;
  if (typeof link === "string") {
    const m = link.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
    if (m) return m[1];
  }
  return null;
}

function normalizeDocsToolArguments(slug, args) {
  const out = { ...(args && typeof args === "object" ? args : {}) };

  if (/CREATE_DOCUMENT_MARKDOWN/i.test(String(slug || ""))) {
    if (!out.markdown_text) {
      out.markdown_text =
        out.markdown || out.content || out.text || out.body || "";
    }
    delete out.markdown;
    delete out.content;
    delete out.text;
    delete out.body;
  } else if (/CREATE_DOCUMENT/i.test(String(slug || ""))) {
    if (
      !out.text &&
      (out.markdown_text || out.markdown || out.content || out.body)
    ) {
      out.text = out.markdown_text || out.markdown || out.content || out.body;
    }
  }

  if (/CREATE_DOCUMENT/i.test(String(slug || "")) && !out.title) {
    out.title = "Untitled";
  }

  return out;
}

/**
 * @param {string} slug
 * @returns {import("../types.js").Tool}
 */
export function makeDocsTool(slug) {
  return {
    name: slug,
    description: "",
    inputSchema: { type: "object", properties: {} },
    async execute(args, context = {}) {
      const normalized = normalizeDocsToolArguments(slug, args);

      if (/GOOGLEDRIVE_TRASH_FILE/i.test(slug)) {
        if (!normalized.file_id && !normalized.fileId) {
          normalized.file_id =
            normalized.document_id ||
            normalized.documentId ||
            normalized.id ||
            normalized.doc_id ||
            normalized.docId ||
            null;
        }
      }

      const result = await executeComposioSlug(slug, normalized, {
        userId: context.userId,
        connectedAccountId: context.connectedAccountId,
      });

      if (result?.successful === false) {
        throw new Error(String(result?.error || "docs tool failed"));
      }

      const data = result?.data ?? {};

      if (/CREATE_DOCUMENT/i.test(slug)) {
        const docId = extractDocId(data);
        if (!docId) {
          // Some Composio payloads omit id but still created — accept title/url.
          const maybeOk =
            data?.title ||
            data?.document?.title ||
            data?.documentUrl ||
            data?.document_url ||
            data?.url;
          if (!maybeOk) {
            console.error(
              "Docs create returned no document id:",
              JSON.stringify(data).slice(0, 500),
            );
            throw new Error("docs tool returned no document confirmation");
          }
          console.warn(
            "Docs create missing id but has title/url — treating as success",
          );
        }
      }

      return data;
    },
  };
}

/**
 * @param {string[]} slugs
 * @returns {import("../types.js").Tool[]}
 */
export function buildDocsTools(slugs) {
  return slugs.map(makeDocsTool);
}
