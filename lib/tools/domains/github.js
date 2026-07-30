import { executeComposioSlug } from "../composioExecute.js";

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

function compactGithubToolData(slug, data) {
  if (
    /LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER/i.test(String(slug || ""))
  ) {
    const repositories = compactGithubRepos(extractGithubRepoArray(data));
    return {
      count: repositories.length,
      may_have_more: Boolean(data?.may_have_more),
      repositories,
      note: "Use count as the number of repos returned. Do not invent a different total. If may_have_more is true, say you are showing the first count and there may be more.",
    };
  }

  if (/GET_THE_AUTHENTICATED_USER/i.test(String(slug || ""))) {
    const u = data?.response_data || data?.response || data?.data || data || {};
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
  return out;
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
