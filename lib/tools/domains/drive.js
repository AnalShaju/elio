import { executeComposioSlug } from "../composioExecute.js";

function extractDriveFileArray(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  for (const key of [
    "files",
    "items",
    "data",
    "details",
    "response_data",
    "response",
  ]) {
    const v = data[key];
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") {
      const nested = extractDriveFileArray(v);
      if (nested.length) return nested;
    }
  }
  return [];
}

function compactDriveFiles(files) {
  return (Array.isArray(files) ? files : [])
    .filter((f) => f && typeof f === "object")
    .map((f) => ({
      id: f.id || null,
      name: f.name || null,
      mimeType: f.mimeType || f.mime_type || null,
      is_folder:
        (f.mimeType || f.mime_type) === "application/vnd.google-apps.folder",
      webViewLink: f.webViewLink || f.web_view_link || f.url || null,
      modifiedTime: f.modifiedTime || f.modified_time || null,
    }))
    .filter((f) => f.id || f.name);
}

function extractDriveFileId(data) {
  if (!data || typeof data !== "object") return null;
  const direct =
    data.id ||
    data.fileId ||
    data.file_id ||
    data.file?.id ||
    data.response_data?.id ||
    data.response?.id ||
    null;
  if (direct) return direct;
  for (const key of ["data", "details", "response_data", "response", "file"]) {
    const nested = data[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const found = extractDriveFileId(nested);
      if (found) return found;
    }
  }
  return null;
}

function compactDriveToolData(slug, data) {
  if (/GOOGLEDRIVE_FIND_FILE/i.test(String(slug || ""))) {
    const files = compactDriveFiles(extractDriveFileArray(data));
    return {
      count: files.length,
      files,
      note: "Use count as the number of files/folders found. Do not invent a different total.",
    };
  }
  return data;
}

function normalizeDriveToolArguments(slug, args) {
  const out = { ...(args && typeof args === "object" ? args : {}) };
  const s = String(slug || "");

  // Composio schemas mix file_id / fileId across drive tools — accept
  // whichever the model gives us and send the one the tool actually expects.
  const fileId =
    out.file_id ||
    out.fileId ||
    out.id ||
    out.document_id ||
    out.documentId ||
    null;

  if (
    /GOOGLEDRIVE_GET_FILE_METADATA|GOOGLEDRIVE_COPY_FILE_ADVANCED/i.test(s)
  ) {
    if (fileId && !out.fileId) out.fileId = fileId;
    delete out.file_id;
  } else if (
    /GOOGLEDRIVE_(TRASH_FILE|UNTRASH_FILE|MOVE_FILE|CREATE_PERMISSION)/i.test(
      s,
    )
  ) {
    if (fileId && !out.file_id) out.file_id = fileId;
    delete out.fileId;
  }

  if (/GOOGLEDRIVE_CREATE_FILE_FROM_TEXT/i.test(s)) {
    if (
      !out.text_content &&
      (out.text || out.content || out.body || out.markdown)
    ) {
      out.text_content = out.text || out.content || out.body || out.markdown;
    }
    if (!out.file_name) {
      out.file_name = out.name || out.title || "Untitled";
    }
    delete out.text;
    delete out.content;
    delete out.body;
    delete out.markdown;
  }

  if (/GOOGLEDRIVE_CREATE_FOLDER/i.test(s) && !out.name) {
    out.name = out.title || out.folder_name || "Untitled folder";
  }

  if (/GOOGLEDRIVE_CREATE_PERMISSION/i.test(s)) {
    if (!out.email_address && out.email) out.email_address = out.email;
    if (!out.type) out.type = out.email_address ? "user" : "anyone";
    if (!out.role) out.role = "reader";
  }

  // MOVE_FILE: accept destination aliases → add_parents.
  if (/GOOGLEDRIVE_MOVE_FILE/i.test(s)) {
    if (
      !out.add_parents &&
      (out.parent_id || out.parentId || out.folder_id || out.destination)
    ) {
      out.add_parents =
        out.parent_id || out.parentId || out.folder_id || out.destination;
    }
  }

  return out;
}

/**
 * @param {string} slug
 * @returns {import("../types.js").Tool}
 */
export function makeDriveTool(slug) {
  return {
    name: slug,
    description: "",
    inputSchema: { type: "object", properties: {} },
    async execute(args, context = {}) {
      const normalized = normalizeDriveToolArguments(slug, args);

      const result = await executeComposioSlug(slug, normalized, {
        userId: context.userId,
        connectedAccountId: context.connectedAccountId,
      });
      if (result?.successful === false) {
        throw new Error(String(result?.error || "drive tool failed"));
      }
      const data = result?.data ?? {};

      if (
        /GOOGLEDRIVE_CREATE_FOLDER|GOOGLEDRIVE_CREATE_FILE_FROM_TEXT|GOOGLEDRIVE_COPY_FILE_ADVANCED/i.test(
          slug,
        )
      ) {
        const id = extractDriveFileId(data);
        if (!id && !data?.name && !data?.webViewLink) {
          console.error(
            "Drive create/copy returned no confirmation:",
            JSON.stringify(data).slice(0, 500),
          );
          throw new Error("drive tool returned no confirmation");
        }
      }

      // Soft-delete often returns empty body — treat as success when execute said ok.
      if (/GOOGLEDRIVE_(TRASH_FILE|UNTRASH_FILE)/i.test(slug)) {
        return {
          ...(data && typeof data === "object" ? data : {}),
          ok: true,
          trashed: /TRASH_FILE/i.test(slug) && !/UNTRASH/i.test(slug),
        };
      }

      return compactDriveToolData(slug, data);
    },
  };
}

/**
 * @param {string[]} slugs
 * @returns {import("../types.js").Tool[]}
 */
export function buildDriveTools(slugs) {
  return slugs.map(makeDriveTool);
}
