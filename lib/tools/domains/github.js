import { executeComposioSlug } from "../composioExecute.js";
import { rememberGithubContext } from "../../core/session.js";

function extractGithubIssueNumber(data) {
  if (!data || typeof data !== "object") return null;
  return (
    data.number ||
    data.issue?.number ||
    data.response_data?.number ||
    data.response?.number ||
    null
  );
}

function unwrapGithubPayload(data) {
  if (!data || typeof data !== "object") return data;
  return (
    data.response_data ||
    data.response ||
    data.data ||
    data.details ||
    data
  );
}

function extractGithubRepoArray(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  for (const key of [
    "repositories",
    "repos",
    "items",
    "data",
    "details",
    "response_data",
    "response",
    "workflow_runs",
    "workflows",
    "jobs",
  ]) {
    const v = data[key];
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") {
      const nested = extractGithubRepoArray(v);
      if (nested.length) return nested;
    }
  }
  return [];
}

function compactGithubRepos(repos) {
  return (Array.isArray(repos) ? repos : [])
    .filter((r) => r && typeof r === "object")
    .map((r) => ({
      full_name: r.full_name || r.fullName || r.name || null,
      name: r.name || null,
      private: Boolean(r.private),
      description: r.description ? String(r.description).slice(0, 120) : null,
      html_url: r.html_url || r.htmlUrl || r.url || null,
    }))
    .filter((r) => r.full_name || r.name);
}

function compactWorkflowRuns(runs) {
  return (Array.isArray(runs) ? runs : [])
    .filter((r) => r && typeof r === "object")
    .slice(0, 12)
    .map((r) => ({
      id: r.id ?? r.run_id ?? null,
      name: r.name || r.display_title || r.workflow_name || null,
      status: r.status || null,
      conclusion: r.conclusion || null,
      branch: r.head_branch || r.branch || null,
      event: r.event || null,
      html_url: r.html_url || r.url || null,
      created_at: r.created_at || r.run_started_at || null,
      updated_at: r.updated_at || null,
      run_number: r.run_number ?? null,
      head_sha: r.head_sha ? String(r.head_sha).slice(0, 7) : null,
    }));
}

function compactWorkflowJobs(jobs) {
  return (Array.isArray(jobs) ? jobs : [])
    .filter((j) => j && typeof j === "object")
    .slice(0, 20)
    .map((j) => {
      const steps = Array.isArray(j.steps)
        ? j.steps
            .filter(
              (s) =>
                s &&
                (s.conclusion === "failure" ||
                  s.conclusion === "cancelled" ||
                  s.status === "in_progress"),
            )
            .slice(0, 8)
            .map((s) => ({
              name: s.name || null,
              status: s.status || null,
              conclusion: s.conclusion || null,
            }))
        : [];
      return {
        id: j.id ?? null,
        name: j.name || null,
        status: j.status || null,
        conclusion: j.conclusion || null,
        html_url: j.html_url || j.url || null,
        started_at: j.started_at || null,
        completed_at: j.completed_at || null,
        failed_or_active_steps: steps,
      };
    });
}

function compactWorkflows(workflows) {
  return (Array.isArray(workflows) ? workflows : [])
    .filter((w) => w && typeof w === "object")
    .slice(0, 20)
    .map((w) => ({
      id: w.id ?? null,
      name: w.name || null,
      path: w.path || null,
      state: w.state || null,
      html_url: w.html_url || w.url || null,
    }));
}

function findDownloadUrl(data) {
  if (!data) return null;
  if (typeof data === "string") {
    if (/^https?:\/\//i.test(data.trim())) return data.trim();
    return null;
  }
  if (typeof data !== "object") return null;
  for (const key of [
    "download_url",
    "downloadUrl",
    "url",
    "file_url",
    "fileUrl",
    "signed_url",
    "signedUrl",
    "s3url",
    "s3_url",
    "uri",
  ]) {
    const v = data[key];
    if (typeof v === "string" && /^https?:\/\//i.test(v)) return v;
  }
  for (const nestedKey of ["file", "files", "data", "response_data", "response"]) {
    const nested = data[nestedKey];
    const found = findDownloadUrl(nested);
    if (found) return found;
  }
  return null;
}

/** Pull a short failure snippet from log-like text for the planner. */
function extractLogFailureSnippet(text, maxChars = 2800) {
  const raw = String(text || "").replace(/\0/g, "");
  if (!raw.trim()) return null;
  // Avoid dumping binary / zip bytes into the model.
  if (/PK\x03\x04/.test(raw.slice(0, 4)) || /[\x00-\x08]/.test(raw.slice(0, 200))) {
    return null;
  }
  const lines = raw.split(/\r?\n/);
  const interesting = lines.filter((line) =>
    /\b(error|failed|failure|exception|fatal|##\[error\]|npm err|traceback|assert|ENOENT|ELIFECYCLE)\b/i.test(
      line,
    ),
  );
  const picked =
    interesting.length > 0
      ? interesting.slice(-40).join("\n")
      : lines.slice(-50).join("\n");
  const trimmed = picked.trim();
  if (!trimmed) return null;
  return trimmed.length > maxChars
    ? `${trimmed.slice(0, maxChars)}\n…(truncated)`
    : trimmed;
}

function compactWorkflowRunDetail(data) {
  const r = unwrapGithubPayload(data);
  if (!r || typeof r !== "object") return data;
  return {
    id: r.id ?? null,
    name: r.name || r.display_title || null,
    status: r.status || null,
    conclusion: r.conclusion || null,
    branch: r.head_branch || null,
    event: r.event || null,
    html_url: r.html_url || r.url || null,
    run_number: r.run_number ?? null,
    run_attempt: r.run_attempt ?? null,
    head_sha: r.head_sha ? String(r.head_sha).slice(0, 7) : null,
    created_at: r.created_at || null,
    updated_at: r.updated_at || null,
    actor: r.actor?.login || r.triggering_actor?.login || null,
    note: "Summarize status/conclusion for the user. Include html_url when useful. If failed, list jobs next or download logs — do not invent error text.",
  };
}

function compactGithubToolData(slug, data) {
  const s = String(slug || "");

  if (/LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER/i.test(s)) {
    const repositories = compactGithubRepos(extractGithubRepoArray(data));
    return {
      count: repositories.length,
      may_have_more: Boolean(data?.may_have_more),
      repositories,
      note: "Use count as the number of repos returned. Do not invent a different total. If may_have_more is true, say you are showing the first count and there may be more.",
    };
  }

  if (/GET_THE_AUTHENTICATED_USER/i.test(s)) {
    const u = unwrapGithubPayload(data) || {};
    const publicRepos = Number(u.public_repos ?? u.publicRepos ?? 0) || 0;
    const ownedPrivate =
      Number(u.owned_private_repos ?? u.ownedPrivateRepos ?? 0) || 0;
    const totalPrivate =
      Number(u.total_private_repos ?? u.totalPrivateRepos ?? ownedPrivate) || 0;
    return {
      login: u.login || null,
      name: u.name || null,
      public_repos: publicRepos,
      owned_private_repos: ownedPrivate,
      total_private_repos: totalPrivate,
      owned_repos_total: publicRepos + ownedPrivate,
      note: "owned_repos_total is public_repos + owned_private_repos (repos this user owns). Do not confuse with collaborator-only repos.",
    };
  }

  if (/LIST_REPOSITORY_WORKFLOWS/i.test(s)) {
    const workflows = compactWorkflows(extractGithubRepoArray(data));
    return {
      count: workflows.length,
      workflows,
      note: "List workflow names/paths briefly. Use workflow id or filename for later run filters.",
    };
  }

  if (/LIST_WORKFLOW_RUNS/i.test(s)) {
    const runs = compactWorkflowRuns(extractGithubRepoArray(data));
    return {
      count: runs.length,
      workflow_runs: runs,
      note: "Lead with failed/cancelled/in_progress runs. Include run id + conclusion + html_url. Ask before rerunning if unclear which run.",
    };
  }

  if (/GET_A_WORKFLOW_RUN$/i.test(s)) {
    return compactWorkflowRunDetail(data);
  }

  if (/LIST_JOBS_FOR_A_WORKFLOW_RUN/i.test(s)) {
    const jobs = compactWorkflowJobs(extractGithubRepoArray(data));
    const failed = jobs.filter((j) => j.conclusion === "failure");
    return {
      count: jobs.length,
      failed_count: failed.length,
      jobs,
      note: "Call out failed job names and failed steps. Offer to download logs or rerun failed jobs.",
    };
  }

  if (/DOWNLOAD_WORKFLOW_RUN_LOGS/i.test(s)) {
    const downloadUrl = findDownloadUrl(data);
    const textBlob =
      typeof data === "string"
        ? data
        : typeof data?.data === "string"
          ? data.data
          : typeof data?.content === "string"
            ? data.content
            : typeof data?.logs === "string"
              ? data.logs
              : null;
    const failure_snippet = extractLogFailureSnippet(textBlob);
    return {
      download_url: downloadUrl,
      failure_snippet,
      note: failure_snippet
        ? "Summarize the failure_snippet in 2–4 plain lines for Telegram. Never paste the whole log."
        : downloadUrl
          ? "Logs are a ZIP download. Give the user the link and a short status summary from prior job/run tools — do not invent stack traces."
          : "Log payload had no readable text. Use LIST_JOBS_FOR_A_WORKFLOW_RUN conclusions instead of inventing errors.",
    };
  }

  if (/RE_RUN_FAILED_JOBS_FROM_A_WORKFLOW_RUN|RE_RUN_A_WORKFLOW$/i.test(s)) {
    return {
      ok: true,
      result: unwrapGithubPayload(data) || data,
      note: "Confirm the rerun started in one short line. Prefer 'reran failed jobs' vs 'reran the whole workflow' based on which tool was used. Include html_url if present.",
    };
  }

  return data;
}

function normalizeGithubToolArguments(slug, args) {
  const out = { ...(args && typeof args === "object" ? args : {}) };
  if (
    /LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER/i.test(String(slug || ""))
  ) {
    // Default API page size is 30 — without this the model often under-counts.
    const per = Number(out.per_page ?? out.perPage);
    out.per_page = Number.isFinite(per) && per > 0 ? Math.min(per, 100) : 100;
    if (!out.type) out.type = "all";
    if (!out.page) out.page = 1;
  }
  if (/LIST_WORKFLOW_RUNS/i.test(String(slug || ""))) {
    const per = Number(out.per_page ?? out.perPage);
    out.per_page = Number.isFinite(per) && per > 0 ? Math.min(per, 20) : 10;
    if (!out.page) out.page = 1;
  }
  if (/LIST_JOBS_FOR_A_WORKFLOW_RUN/i.test(String(slug || ""))) {
    const per = Number(out.per_page ?? out.perPage);
    out.per_page = Number.isFinite(per) && per > 0 ? Math.min(per, 50) : 30;
  }
  // Normalize run_id from common aliases the model may invent.
  if (out.run_id == null && out.runId != null) out.run_id = out.runId;
  if (out.run_id == null && out.id != null && /WORKFLOW_RUN/i.test(slug)) {
    out.run_id = out.id;
  }
  return out;
}

function maybeRememberGithubContext(userId, args, data) {
  if (!userId) return;
  const owner = args?.owner || data?.owner?.login || data?.repository?.owner?.login;
  const repo = args?.repo || data?.repository?.name || data?.name;
  const runId = args?.run_id ?? data?.id ?? null;
  if (!owner && !repo && runId == null) return;
  rememberGithubContext(userId, {
    owner: owner ? String(owner) : undefined,
    repo: repo ? String(repo) : undefined,
    runId: runId != null ? Number(runId) || runId : undefined,
  });
}

/**
 * @param {string} slug
 * @returns {import("../types.js").Tool}
 */
export function makeGithubTool(slug) {
  return {
    name: slug,
    description: "",
    inputSchema: { type: "object", properties: {} },
    async execute(args, context = {}) {
      const normalized = normalizeGithubToolArguments(slug, args);
      const { userId, connectedAccountId } = context;

      async function executeOnce(pageArgs) {
        console.log(
          "Github execute:",
          slug,
          "userId=",
          userId,
          "args=",
          JSON.stringify({
            owner: pageArgs.owner,
            repo: pageArgs.repo,
            title: pageArgs.title,
            issue_number: pageArgs.issue_number || pageArgs.issueNumber,
            body: pageArgs.body ? String(pageArgs.body).slice(0, 80) : undefined,
            q: pageArgs.q || pageArgs.query,
            state: pageArgs.state,
            type: pageArgs.type,
            per_page: pageArgs.per_page,
            page: pageArgs.page,
            run_id: pageArgs.run_id,
            workflow_id: pageArgs.workflow_id,
            status: pageArgs.status,
            branch: pageArgs.branch,
          }),
        );

        const result = await executeComposioSlug(slug, pageArgs, {
          userId,
          connectedAccountId,
        });
        if (result?.successful === false) {
          throw new Error(String(result?.error || "github tool failed"));
        }
        return result?.data ?? {};
      }

      // Paginate list-repos so "how many repos" isn't stuck on the first 30/100.
      if (/LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER/i.test(slug)) {
        const perPage = Number(normalized.per_page) || 100;
        const all = [];
        let mayHaveMore = false;
        const maxPages = 5;
        for (let page = 1; page <= maxPages; page++) {
          const data = await executeOnce({
            ...normalized,
            per_page: perPage,
            page,
          });
          const batch = extractGithubRepoArray(data);
          all.push(...batch);
          if (batch.length < perPage) {
            mayHaveMore = false;
            break;
          }
          if (page === maxPages) {
            mayHaveMore = true;
          }
        }
        return compactGithubToolData(slug, {
          repositories: all,
          may_have_more: mayHaveMore,
        });
      }

      const data = await executeOnce(normalized);

      if (/CREATE_AN_ISSUE$/i.test(slug) || /CREATE_AN_ISSUE[^_]/i.test(slug)) {
        const num = extractGithubIssueNumber(data);
        if (!num && !data.html_url && !data.url) {
          console.error(
            "Github create issue returned no confirmation:",
            JSON.stringify(data).slice(0, 500),
          );
          throw new Error("github tool returned no issue confirmation");
        }
      }

      maybeRememberGithubContext(userId, normalized, unwrapGithubPayload(data));
      return compactGithubToolData(slug, data);
    },
  };
}

/**
 * @param {string[]} slugs
 * @returns {import("../types.js").Tool[]}
 */
export function buildGithubTools(slugs) {
  return slugs.map(makeGithubTool);
}
