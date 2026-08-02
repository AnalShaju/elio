/**
 * Lightweight heuristic: should this ask use the multi-step workflow path?
 * Keeps single-tool chat on the normal planner.
 */

const DOMAIN_PATTERNS = [
  { id: "github", re: /\b(github|pull\s*requests?|\bprs?\b|issues?|commits?|repos?(?:itory|itories)?|ci|workflow|actions?)\b/i },
  { id: "docs", re: /\b(google\s*docs?|documents?)\b/i },
  { id: "drive", re: /\b(google\s*drive|my\s*drive|\bfolder\b|\btrash\b.{0,20}\bfile)\b/i },
  { id: "calendar", re: /\b(calend[ae]r|schedule|meeting|book a call|find time)\b/i },
  { id: "tasks", re: /\b(tasks?|todo|to-?do|remind(?:er)?)\b/i },
  { id: "gmail", re: /\b(gmail|inbox|e-?mails?|mails?|unread|reply(?:\s+all)?|forward(?:\s+this)?|draft an? e-?mail|meeting invitation|calendar invite)\b/i },
  { id: "search", re: /\b(research|look up|search the web|latest|news about|updates?\s+on)\b/i },
];

const MULTI_STEP_SHAPES = [
  /\bcompar(?:e|ing)\b/i,
  /\bresearch\b.+\b(creat|write|draft|summar|docs?|document)/i,
  /\b(creat|write|draft|summar)\b.+\b(from|based on|using)\b/i,
  /\bschedule\b.+\b(based on|from|using)\b/i,
  /\b(search|find)\b.+\b(and|then)\b.+\b(compar|creat|schedul|summar|open|draft|reply|forward)/i,
  /\b(?:email|mail|gmail|inbox)\b.+\b(and|then)\b.+\b(calend|schedul|github|issue|docs?|document|remind|task|summar)/i,
  /\b(find|read|summar).+\b(?:email|mail|inbox).+\b(add|creat|schedul|open|draft|reply)/i,
  /\band then\b/i,
  /\bafter that\b/i,
  /\bbased on (this|that|the)\b/i,
];

export function domainsInMessage(text) {
  const t = String(text || "");
  return DOMAIN_PATTERNS.filter((d) => d.re.test(t)).map((d) => d.id);
}

/**
 * @param {string} text
 * @returns {boolean}
 */
export function looksLikeWorkflow(text) {
  const t = String(text || "").trim();
  if (!t || t.length < 12) return false;

  const domains = domainsInMessage(t);
  if (MULTI_STEP_SHAPES.some((re) => re.test(t)) && domains.length >= 1) {
    return true;
  }
  // Two+ integrations mentioned with a joining phrase → workflow.
  if (
    domains.length >= 2 &&
    /\b(and|then|with|from|against|vs\.?|versus|using|into)\b/i.test(t)
  ) {
    return true;
  }
  return false;
}
