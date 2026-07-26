/**
 * Temporary smoke test — run with:
 *   node tmp-calendar-tools-test.js
 *
 * Deletes safely after confirming all 7 Google Calendar tools come back.
 */
import {
  CALENDAR_TOOL_SLUGS,
  fetchCalendarTools,
} from "./llm.js";

const TEST_USER_ID = process.argv[2] || "calendar-tools-test-user";

console.log("Requested slugs (" + CALENDAR_TOOL_SLUGS.length + "):");
for (const slug of CALENDAR_TOOL_SLUGS) {
  console.log("  -", slug);
}

console.log("\nFetching via fetchCalendarTools(" + JSON.stringify(TEST_USER_ID) + ")...\n");

const tools = await fetchCalendarTools(TEST_USER_ID);
const names = tools.map((t) => t?.function?.name || t?.name || "(unnamed)");

console.log("Returned count:", tools.length);
console.log("Returned names:");
for (const name of names) {
  console.log("  -", name);
}

const missing = CALENDAR_TOOL_SLUGS.filter((slug) => !names.includes(slug));
const extra = names.filter((name) => !CALENDAR_TOOL_SLUGS.includes(name));

if (missing.length) {
  console.log("\nMISSING:", missing.join(", "));
}
if (extra.length) {
  console.log("\nEXTRA:", extra.join(", "));
}
if (!missing.length && tools.length === CALENDAR_TOOL_SLUGS.length) {
  console.log("\nOK — all 7 calendar tools returned.");
} else {
  console.log("\nNOT OK — expected 7 exact matches.");
  process.exitCode = 1;
}
