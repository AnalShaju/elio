import { executeComposioSlug } from "../composioExecute.js";

function isValidIanaTimezone(tz) {
  if (!tz || typeof tz !== "string") return false;
  try {
    Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

// Composio strips timezone offsets from datetimes and falls back to UTC when
// timezone is omitted — so "5pm" without Asia/Kolkata lands 5.5h off and looks
// "missing" when the user checks their local calendar.
function normalizeCalendarToolArguments(slug, args, timezone) {
  const out = { ...(args && typeof args === "object" ? args : {}) };
  const tz = isValidIanaTimezone(timezone) ? timezone : "Asia/Kolkata";
  const mutating =
    /CREATE_EVENT|QUICK_ADD|UPDATE_EVENT|PATCH_EVENT|DELETE_EVENT|FIND_EVENT|EVENTS_LIST|FIND_FREE_SLOTS/i.test(
      String(slug || ""),
    );

  if (mutating && !out.calendar_id && !out.calendarId) {
    out.calendar_id = "primary";
  }

  // UPDATE/DELETE need event_id — accept common aliases from the model.
  if (/UPDATE_EVENT|DELETE_EVENT|PATCH_EVENT/i.test(String(slug || ""))) {
    if (!out.event_id) {
      out.event_id =
        out.eventId ||
        out.id ||
        out.event_Id ||
        out.event?.id ||
        null;
    }
    delete out.eventId;
  }

  if (
    /CREATE_EVENT|UPDATE_EVENT|PATCH_EVENT|QUICK_ADD/i.test(String(slug || ""))
  ) {
    if (!out.timezone) out.timezone = tz;
    // Meet links often fail on personal Gmail and can abort the whole create.
    if (out.create_meeting_room === undefined) out.create_meeting_room = false;

    if (
      /CREATE_EVENT|UPDATE_EVENT/i.test(String(slug || "")) &&
      out.start_datetime &&
      !out.end_datetime &&
      out.event_duration_hour == null &&
      out.event_duration_minutes == null
    ) {
      out.event_duration_hour = 1;
      out.event_duration_minutes = 0;
    }

    // Strip Z / offsets — Composio wants naive local time + separate timezone.
    for (const key of ["start_datetime", "end_datetime"]) {
      if (typeof out[key] === "string") {
        out[key] = out[key]
          .replace(/\.\d{1,3}/, "")
          .replace(/(Z|[+-]\d{2}:?\d{2})$/i, "");
      }
    }
  }

  return out;
}

/**
 * @param {string} slug
 * @returns {import("../types.js").Tool}
 */
export function makeCalendarTool(slug) {
  return {
    name: slug,
    description: "",
    inputSchema: { type: "object", properties: {} },
    async execute(args, context = {}) {
      const normalized = normalizeCalendarToolArguments(
        slug,
        args,
        context.timezone,
      );

      if (/UPDATE_EVENT|DELETE_EVENT/i.test(slug) && !normalized.event_id) {
        throw new Error(
          "calendar update/delete requires event_id — find the event first",
        );
      }

      if (/UPDATE_EVENT/i.test(slug) && !normalized.start_datetime) {
        throw new Error(
          "calendar update requires start_datetime — pass the new or existing start time",
        );
      }

      const result = await executeComposioSlug(slug, normalized, {
        userId: context.userId,
        connectedAccountId: context.connectedAccountId,
      });

      if (result?.successful === false) {
        throw new Error(String(result?.error || "calendar tool failed"));
      }

      const data = result?.data ?? {};

      // CREATE/UPDATE should return an event id or link — otherwise don't let the
      // model claim it landed on the calendar.
      if (/CREATE_EVENT|UPDATE_EVENT|QUICK_ADD/i.test(slug)) {
        const eventId =
          data.id ||
          data.event_id ||
          data.eventId ||
          data.response_data?.id ||
          data.response?.id ||
          normalized.event_id ||
          null;
        const htmlLink =
          data.htmlLink ||
          data.html_link ||
          data.response_data?.htmlLink ||
          data.response?.htmlLink;
        if (!eventId && !htmlLink) {
          console.error(
            "Calendar mutate returned no event id/link:",
            JSON.stringify(data).slice(0, 500),
          );
          throw new Error("calendar tool returned no event confirmation");
        }
      }

      // DELETE often returns empty body — treat execute success as ok.
      if (/DELETE_EVENT/i.test(slug)) {
        return {
          ...(data && typeof data === "object" ? data : {}),
          deleted: true,
        };
      }

      return data;
    },
  };
}

/**
 * @param {string[]} slugs
 * @returns {import("../types.js").Tool[]}
 */
export function buildCalendarTools(slugs) {
  return slugs.map(makeCalendarTool);
}
