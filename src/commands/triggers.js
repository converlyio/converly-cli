/**
 * Trigger-source commands beyond the catalogue: connecting a source that
 * needs setup outside the CLI. Most sources run an OAuth sign-in on a
 * Converly-hosted page; the api source instead hands out webhook
 * credentials for the site's backend.
 *
 * The catalogue itself (`converly triggers`) lives in flows.js next to
 * the other flow-building lookups.
 */

import { apiRequest } from "../http.js";
import { assertIdSegment } from "./ids.js";

export async function connect({ args, flags, origin }) {
  if (!args[0]) {
    throw new Error(
      "Missing trigger source. Usage: converly triggers connect <source> --site <site_id> (run `converly triggers` for the source slugs)."
    );
  }
  if (!flags.site) {
    throw new Error(
      "Missing --site. Pass the site id (from `converly sites list`) this trigger connection is for."
    );
  }

  const handoff = await apiRequest(origin, "POST", "/handoffs", {
    body: {
      purpose: "connect_trigger_source",
      trigger_source: args[0],
      site_id: flags.site,
    },
  });

  // A healthy existing connection short-circuits with already_connected
  // instead of a link — no waiting, nothing for a human to open.
  if (handoff.already_connected) {
    const steps = handoff.user_steps_remaining ?? [];
    return {
      ...handoff,
      next_step: steps.length
        ? "Already connected — no link needed. BUT these steps are still outstanding and Converly can't verify them: " +
          steps.join(" ") +
          " Confirm with the user before treating setup as done."
        : "Already connected — no link needed. Build flows with this source now.",
    };
  }

  // The api source shows credentials instead of running an OAuth
  // sign-in, so the follow-up instructions differ.
  const nextStep =
    args[0] === "api"
      ? "A human must open `url` in a browser. The page shows the webhook URL and secret, " +
        "which they hand to whoever maintains the site's backend. Then run " +
        "`converly handoffs wait " +
        handoff.id +
        "` to confirm it completed. Completion means the credentials were " +
        "issued, NOT that the backend call is wired up — that remaining step " +
        "is only proven when the first conversion arrives."
      : "A human must open `url` in a browser and sign in to the platform there. " +
        "Then run `converly handoffs wait " +
        handoff.id +
        "` to confirm it completed. If the completed result lists " +
        "`user_steps_remaining`, connecting alone is NOT enough — relay those " +
        "steps to the human and treat setup as unfinished until they're done.";
  return { ...handoff, next_step: nextStep };
}

/**
 * List a CONNECTED platform's filter options — the account's REAL forms /
 * event types, with ids and names — so a specific one can be offered to the
 * user and written back as the flow's trigger_config.filters. This is the
 * middle of the narrowing loop: `triggers connect` → `handoffs wait` →
 * `triggers options`. Only requires_connection providers (Typeform,
 * Calendly, Acuity, Jotform) support it; browser-detected form tools narrow
 * by page instead (`flows create --pages`).
 */
export async function options({ args, flags, origin }) {
  if (!args[0]) {
    throw new Error(
      "Missing trigger source. Usage: converly triggers options <source> --site <site_id> (a requires_connection provider slug from `converly triggers`, e.g. typeform, calendly, acuity-scheduling, jotform)."
    );
  }
  if (!flags.site) {
    throw new Error(
      "Missing --site. Pass the site id (from `converly sites list`) the connection belongs to."
    );
  }
  assertIdSegment(flags.site, "site id");

  const result = await apiRequest(
    origin,
    "GET",
    `/sites/${flags.site}/trigger-filter-options`,
    {
      query: {
        integration_id: args[0],
        query: flags.query,
        limit: flags.limit,
      },
    }
  );

  const nextStep = result.next_step?.startsWith("converly ") ? `\`${result.next_step}\`` : result.next_step;
  if (!result.example_filters) return result;
  const selection = /ask the user which (?:listed value|one) is theirs/i.test(nextStep ?? "") ? "" : "Ask the user which listed value is theirs and use that. ";
  return { ...result, next_step: `${selection}Never invent values that are not in this list.${nextStep ? ` ${nextStep}` : ""}` };
}
