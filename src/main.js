/**
 * Converly CLI entry point.
 *
 * Contract with callers (humans and AI agents):
 * - When stdout is not a terminal, stdout is ALWAYS a single JSON document
 *   (the result). In a terminal a few commands print sentences instead;
 *   `--output json` restores JSON there (see output.js).
 * - Human-facing progress goes to stderr.
 * - Exit 0 on success, 1 on any failure, with a JSON error on stderr.
 */

import { createRequire } from "node:module";
import { resolveOrigin } from "./config.js";
import { ApiError, AuthMissingError, setDefaultIdempotencyKey } from "./http.js";
import * as auth from "./commands/auth.js";
import * as emails from "./commands/emails.js";
import * as sites from "./commands/sites.js";
import * as destinations from "./commands/destinations.js";
import * as flows from "./commands/flows.js";
import * as triggers from "./commands/triggers.js";
import * as events from "./commands/events.js";
import * as misc from "./commands/misc.js";
import * as help from "./commands/help.js";
import {
  OUTPUT_MODES,
  formatError,
  formatResult,
  resolveOutputMode,
  resolveErrorMode,
  translateError,
} from "./output.js";

const require = createRequire(import.meta.url);
const { version: VERSION } = require("../package.json");

/** Flags that never take a value. */
const BOOLEAN_FLAGS = new Set([
  "on",
  "off",
  "staging",
  "signup",
  "refresh",
  "custom",
  "enhanced",
  "help",
  "version",
  "no-open",
  "yes",
  "device",
  "browser",
]);

// Explicit boolean values are accepted ONLY as the exact words true/false
// (case-insensitive). Anything else — `flase`, `0`, `no` — must be an
// error, never a silent coercion, because these flags include destructive
// ones (`--yes` deletes a flow or sends a support request).
function parseBoolStrict(value) {
  const v = String(value).toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  return undefined;
}

export function parseArgv(argv) {
  const args = [];
  const flags = {};
  // Value-taking flags that were given no value (next token missing or
  // another flag). main() turns these into a clean error rather than
  // letting them default to a surprising `true`.
  const missingValueFlags = [];
  // Boolean flags given a value that isn't exactly true/false.
  const invalidBooleanFlags = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        const name = token.slice(2, eq);
        const value = token.slice(eq + 1);
        if (BOOLEAN_FLAGS.has(name)) {
          // `--signup=false` → false; `--yes=flase` / `--yes=0` are
          // NOT silently true — they're errors. Default the stored value to
          // the SAFE false so nothing downstream acts destructively even in
          // the window before we report the error.
          const parsed = parseBoolStrict(value);
          if (parsed === undefined) {
            flags[name] = false;
            invalidBooleanFlags.push({ name, value });
          } else {
            flags[name] = parsed;
          }
        } else {
          flags[name] = value;
          // An explicit empty value ("--api=", "--idempotency-key=") is
          // never a valid selector — treat it as missing, not "".
          if (value === "" && name !== "to") missingValueFlags.push(name);
        }
      } else {
        const name = token.slice(2);
        const next = argv[i + 1];
        if (BOOLEAN_FLAGS.has(name)) {
          // A boolean flag may be followed by an explicit true/false word.
          // Consume it so `--yes false` genuinely
          // DISABLE the flag. Any OTHER following token is a positional (not
          // this flag's value) — so `--yes maybe` is bare-true + "maybe"
          // positional, and the command's positional-arity check catches it.
          if (
            next !== undefined &&
            (next.toLowerCase() === "true" || next.toLowerCase() === "false")
          ) {
            flags[name] = next.toLowerCase() === "true";
            i++;
          } else {
            flags[name] = true;
          }
        } else if (next === undefined || next.startsWith("--")) {
          // A value-taking flag with no value is an error, not a silent
          // `true` (which turned `--api --staging` into origin "https://true").
          flags[name] = true;
          missingValueFlags.push(name);
        } else if (next === "") {
          // An explicit empty value ("--api ''") is not a valid selector.
          flags[name] = "";
          if (name !== "to") missingValueFlags.push(name);
          i++;
        } else {
          flags[name] = next;
          i++;
        }
      }
    } else {
      args.push(token);
    }
  }
  return { args, flags, missingValueFlags, invalidBooleanFlags };
}

/**
 * Flags every command accepts: deployment targeting (--staging, --api),
 * help/version, and plumbing the entry point reads before the handler.
 */
const GLOBAL_FLAGS = new Set([
  "staging",
  "api",
  "help",
  "version",
  "idempotency-key",
  "no-open",
  "yes",
  "output",
]);

/**
 * Registry: "group verb" (or a single word) → handler + usage line +
 * the flags the handler reads (anything else is rejected — see the
 * strict check in main()). Usage lines double as the agent-facing
 * documentation, so they carry the flags and an example where the
 * shape isn't obvious.
 */
export const COMMANDS = {
  "emails get": {
    run: emails.get,
    usage: "converly emails get <site_id>",
    flags: [],
    help: "Show a website’s three kinds of email. The Digest is a regular summary of conversions. Errors tells people when a conversion fails to send. Notifications email people when a flow, or the whole website, gets an unusual number of conversions. Shows each one’s settings and recipients, and the schedule for the Digest and each notification.",
  },
  "emails digest": {
    run: emails.digest,
    usage: "converly emails digest <site_id> --frequency weekly|daily|off [--to a@x.com,b@y.com]",
    flags: ["frequency", "to"],
    help: "Set the Digest to weekly (Fridays at 3 PM), daily (every day at 8 AM) or off, in the website’s time zone. --to replaces the list with up to 10 addresses. Without --to the list stays the same. Use --to= to clear the list while emails are off. Confirm every new address with the person first, because everyone on the list sees this website’s numbers.",
  },
  "emails errors": {
    run: emails.errors,
    usage: "converly emails errors <site_id> --mode instant|daily|off [--to a@x.com,b@y.com]",
    flags: ["mode", "to"],
    help: "Set Errors to instant (an email as each conversion fails, up to 3 a day, with any more in a summary the next morning), daily (one summary each morning, only if something failed) or off. --to works as for the Digest.",
  },
  "notifications create": {
    run: emails.createNotification,
    usage: "converly notifications create <site_id> --name <name> --flow <flow_id|site|any> --operator fewer|exactly|more --threshold <number> --period day|weekday|week [--to a@x.com,b@y.com] [--idempotency-key <key>]",
    flags: ["name", "flow", "operator", "threshold", "period", "to"],
    help: "Email people when conversions are fewer than, exactly or more than a number in a day, on a weekday or in a week. Converly checks each night for the period that just ended, in the website’s time zone. --flow is required. --flow site adds up every conversion on the website (the dashboard calls it This whole site, or This whole account when the account has one website). --flow any checks each active flow on its own and emails if any one matches (Any individual flow). A flow ID from converly flows list for this website watches just that flow. If the person doesn’t say what to watch, use --flow site. --operator is fewer (fewer than), exactly or more (more than). --threshold is the number of conversions. With fewer it must be at least 1, so \"fewer than 1\" means no conversions. --period day checks every day, weekday checks Monday to Friday and skips weekends, and week checks each week ending Sunday. --name shows in the Emails tab and in the email. --to takes up to 10 addresses. Without --to, Converly sends to the signed-in person. If no person is available, supply --to. Reuse --idempotency-key if you retry. Confirm every new address with the person first, because everyone on the list sees this website’s numbers.",
  },
  "notifications update": {
    run: emails.updateNotification,
    usage: "converly notifications update <site_id> <notification_id> [--name <name>] [--flow <flow_id|site|any>] [--operator fewer|exactly|more] [--threshold <number>] [--period day|weekday|week] [--to a@x.com,b@y.com] [--on | --off]",
    flags: ["name", "flow", "operator", "threshold", "period", "to", "on", "off"],
    help: "Change a notification, or turn it off and on with --off and --on. Only the options you give change. --flow site chooses This whole site, --flow any chooses Any individual flow, and a flow ID chooses one flow. Without --flow the choice stays the same. --to replaces the list with up to 10 addresses. Without --to the list stays the same. Use --to= to clear the list while emails are off. See notifications create for what each option means. Confirm every new address with the person first, because everyone on the list sees this website’s numbers.",
  },
  "notifications delete": {
    run: emails.deleteNotification,
    usage: "converly notifications delete <site_id> <notification_id>",
    flags: [],
    help: "Delete a notification. It stops sending emails.",
  },

  "login": {
    run: auth.login,
    usage: "converly login [--signup] [--device] [--browser] [--staging] [--no-open]",
    flags: ["signup", "no-open", "device", "browser", "label"],
    help: "Log in. Default: opens a browser ON THIS MACHINE (the redirect hands the credential back here, so a phone or another computer can't complete it). --device instead shows a short code and a URL you approve from ANY device, which is the way to log in on a server, in CI, or from a headless agent. --signup sends new users to account creation (free trial starts automatically). --no-open prints the browser URL instead of launching it. --label names the device-login key shown in Settings. On CI/SSH/headless machines the default automatically uses device login; --browser forces the local browser flow instead. Credentials are stored in ~/.converly/config.json.",
  },
  "logout": {
    run: auth.logout,
    usage: "converly logout [--staging]",
    flags: [],
    help: "Forget the stored login for this deployment.",
  },
  "whoami": {
    run: auth.whoami,
    usage: "converly whoami",
    flags: [],
    help: "Show the current account: subscription state and sites.",
  },
  "status": {
    run: sites.status,
    usage: "converly status [--site <site_id>]",
    flags: ["site"],
    help: "The ordered setup checklist for a site: what's done, what needs action (with the exact command), what to ask the user, and what only a human can verify. Run this FIRST. Defaults to the account's only site.",
  },
  "sites list": {
    run: sites.list,
    usage: "converly sites list [--limit N]",
    flags: ["limit", "starting-after"],
    help: "List the account's sites.",
  },
  "sites get": {
    run: sites.get,
    usage: "converly sites get <site_id>",
    flags: [],
    help: "Fetch one site.",
  },
  "sites create": {
    run: sites.create,
    usage: "converly sites create [--name X] [--domain example.com] [--timezone Z]",
    flags: ["name", "domain", "timezone"],
    help: "Create a site. Most accounts already have a default site — prefer `sites update` on it. Refused with site_limit_reached when the account's plan has no free site.",
  },
  "sites update": {
    run: sites.update,
    usage: "converly sites update <site_id> [--name X] [--domain example.com] [--timezone Z]",
    flags: ["name", "domain", "timezone"],
    help: "Update a site. Setting --domain is REQUIRED before tracking works (events from unknown domains are rejected).",
  },
  "install snippet": {
    run: sites.snippet,
    usage: "converly install snippet <site_id>",
    flags: [],
    help: "Get the <script> tag to add to the website's <head>.",
  },
  "install status": {
    run: sites.installStatus,
    usage: "converly install status <site_id>",
    flags: [],
    help: 'Check whether tracking is live. The loader phones home on page load, so after installing, open any page of the site once and re-run this. detection "confirmed" means the loader was seen running (or a conversion was captured). origin_authorized false means the loader runs but the site domain does not match, so conversions get rejected. Fix that with sites update. "never_seen" means it never phoned home. Either it is not installed (site builders need a republish) or no page has loaded since install. Webflow-app installs and privacy-signal visitors never send heartbeats, so for those prove capture with a real submission in events list.',
  },
  "destinations types": {
    run: destinations.types,
    usage: "converly destinations types",
    flags: [],
    help: "Catalogue of ad platforms Converly can send conversions to.",
  },
  "destinations list": {
    run: destinations.list,
    usage: "converly destinations list [--site <site_id>]",
    flags: ["site"],
    help: "The account's destinations and whether each is connected. Pass --site on multi-site accounts; omitting it there is refused (site_id_required).",
  },
  "destinations get": {
    run: destinations.get,
    usage: "converly destinations get <type> [--site <site_id>]   (e.g. google-ads)",
    flags: ["site"],
    help: "One destination's connection state. Pass --site on multi-site accounts; omitting it there is refused (site_id_required).",
  },
  "destinations connect": {
    run: destinations.connect,
    usage: "converly destinations connect <type> --site <site_id>",
    flags: ["site", "return-url"],
    help: "Create a connect link for an ad platform. A HUMAN must open the returned url in a browser to authorize; then `converly handoffs wait <id>`.",
  },
  "destinations conversions": {
    run: destinations.conversions,
    usage: "converly destinations conversions <type> [--refresh] [--site <site_id>]",
    flags: ["refresh", "site"],
    help: "List the conversion actions / pixel events available in a connected destination (the picker for flow configs). Pass --site on multi-site accounts; omitting it there is refused (site_id_required) so the wrong site's ad account can never be read by accident.",
  },
  "destinations create-conversion": {
    run: destinations.createConversion,
    usage:
      "converly destinations create-conversion <type> --name <name> [--site <site_id>] [--category <cat>] [--event-type <t>] [--conversion-method <m>] [--idempotency-key <k>]",
    flags: ["name", "site", "category", "event-type", "conversion-method", "idempotency-key"],
    help: "Create a NEW conversion in a connected ad platform, for when the account has none to pick. ASK THE CUSTOMER FIRST — this writes a permanent object into their real ad account (a ChatGPT Ads event can never be deleted; a LinkedIn rule applies to all live campaigns). Google Ads/LinkedIn need --category, LinkedIn also --conversion-method (from the conversions list's creatable_methods), ChatGPT Ads needs --event-type. Only some connections support create — check supports_create on `converly destinations conversions <type>` first. Needs the destination_conversions:write (or destinations:write) scope.",
  },
  "handoffs get": {
    run: destinations.handoffGet,
    usage: "converly handoffs get <handoff_id>",
    flags: [],
    help: "Check a connect link's status once.",
  },
  "handoffs wait": {
    run: destinations.handoffWait,
    usage: "converly handoffs wait <handoff_id> [--timeout seconds]",
    flags: ["timeout"],
    help: "Poll a connect link until it completes (default timeout 600s). Exits non-zero if it expires or is cancelled.",
  },
  "triggers": {
    run: flows.triggerTypes,
    usage: "converly triggers [<tool>] [--platform webflow|wordpress|wix|framer]",
    flags: ["platform"],
    help: "Catalogue of trigger types and form-tool provider slugs. Use a slug from providers[] as the flow's trigger integrationId. Pass a tool slug to see its filter fields and an illustrative command.",
  },
  "triggers connect": {
    run: triggers.connect,
    usage: "converly triggers connect <source> --site <site_id>   (e.g. api)",
    flags: ["site"],
    help: "Create a connect link for a trigger source that needs setup outside the CLI. For most sources a HUMAN opens the returned url and signs in to the platform there. For the api source the page shows the site's webhook URL + secret, which the human hands to whoever maintains the backend. Then `converly handoffs wait <id>`.",
  },
  "triggers options": {
    run: triggers.options,
    usage: "converly triggers options <source> --site <site_id> [--query <text>] [--limit N]   (e.g. typeform)",
    flags: ["site", "query", "limit"],
    help: "List a CONNECTED platform's filter options — the account's REAL forms / event types (with ids + names) — so you can offer the user a specific one instead of inventing values. Only connected providers support this command. Connect first with `converly triggers connect`. Apply a value from the result with the returned --filters command. --query filters value names (case-insensitive); --limit caps values per field (default 50). Browser-detected form tools narrow by page instead (`converly flows create --pages`).",
  },
  "actions": {
    run: flows.actionTypes,
    usage: "converly actions <destination_type>   (e.g. google-ads)",
    flags: [],
    help: "The action config schema + example for one destination. Read this before building a flow's actions_config.",
  },
  "flows list": {
    run: flows.list,
    usage: "converly flows list [--site <site_id>] [--limit N]",
    flags: ["site", "limit", "starting-after"],
    help: "List flows.",
  },
  "flows get": {
    run: flows.get,
    usage: "converly flows get <flow_id>",
    flags: [],
    help: "Fetch one flow.",
  },
  "flows create": {
    run: flows.create,
    usage: "converly flows create --site <id> --name <name> --trigger <slug> --destination <slug> [--conversion-id <id> | --event-name <name>] [--value N --currency USD] [--pages /a,/b | --filters '<rules>'] | --json '<body>'   (api trigger: --trigger api --key <webhook-key>, no --pages)",
    flags: ["json", "site", "name", "description", "trigger", "key", "pages", "filters", "destination", "conversion-id", "event-name", "custom", "value", "currency", "enhanced"],
    help: "Create a draft flow. Pass --filters with the rules shown by converly triggers <tool>. Simple form covers one trigger + one destination; --json takes the full flow body for anything richer. ALWAYS let the user pick the conversion rather than choosing one for them — run `converly destinations conversions <destination>` first and offer them the real list, since firing the wrong conversion quietly corrupts their reporting (Meta alone has ~17 standard events, so --event-name Lead is a guess, not a default). Google Ads takes --conversion-id, Meta and GA4 take --event-name, and --custom marks an event that isn't in the platform's standard list. --pages is OPTIONAL: omit it and the form trigger fires on every page (the common case); pass it to restrict to specific paths, e.g. --pages /contact,/demo. No filter is required. The api (webhook) trigger takes --key, the webhook identifier, instead of --pages.",
  },
  "flows update": {
    run: flows.update,
    usage: "converly flows update <flow_id> --json '{\"name\":\"...\"}' | --filters '<rules>'",
    flags: ["json", "filters"],
    help: "Update flow fields. Pass --filters to change filters while keeping the current tool. Never pass status here — use publish/unpublish.",
  },
  "flows delete": {
    run: flows.remove,
    usage: "converly flows delete <flow_id> --yes",
    flags: ["yes"],
    help: "Delete a flow permanently. If the user only wants the flow to stop sending, unpublish it instead of deleting it. Requires --yes. If the flow is published, deleting also removes it from the live config, so it stops firing immediately.",
  },
  "flows validate": {
    run: flows.validate,
    usage: "converly flows validate <flow_id>",
    flags: [],
    help: "Non-mutating publish-readiness check. Returns problems[] (blockers) and warnings[] (site not ready — e.g. domain missing).",
  },
  "flows publish": {
    run: flows.publish,
    usage: "converly flows publish <flow_id>",
    flags: [],
    help: "Publish a flow live. Also returns warnings[] about site readiness.",
  },
  "flows unpublish": {
    run: flows.unpublish,
    usage: "converly flows unpublish <flow_id>",
    flags: [],
    help: "Take a flow offline.",
  },
  "events list": {
    run: events.list,
    usage: "converly events list [--site <id>] [--flow <id>] [--email x@y.com] [--status completed|failed] [--since ISO] [--until ISO] [--limit N]",
    flags: ["site", "flow", "email", "status", "since", "until", "limit"],
    help: "Recent conversion events (bounded snapshot, max 100 — narrow with filters, there is no paging). To confirm a test, pass the email the user submitted with --email. Emails are never shown in results.",
  },
  "events get": {
    run: events.get,
    usage: "converly events get <event_id>",
    flags: [],
    help: "One event with per-destination delivery status and any pipeline notices.",
  },
  "docs search": {
    run: help.search,
    usage: 'converly docs search "<question>"   (e.g. "cookie banner")',
    flags: [],
    help: "Search Converly's help articles. Use this before answering a question about how Converly or an ad platform behaves, instead of answering from memory. Returns the matching articles; read one with `converly docs read <url>`.",
  },
  "docs read": {
    run: help.read,
    usage: "converly docs read <article url> [--part N]",
    flags: ["part"],
    help: "Read one help article in full, by the url `docs search` returned. Use --part N to read another part of a long article.",
  },
  "support": {
    run: help.support,
    usage: 'converly support --kind connection_problem|form_tool_request|delivery_problem|question --message "<what happened>" [--platform <name>] [--site <site_id>] --yes',
    flags: ["kind", "message", "platform", "site", "yes"],
    help: "Send a request to Converly support for the account. ASK THE USER FIRST and only send once they say yes; --yes records that they agreed. Converly adds the account, site and recent history itself, so --message only needs what happened and what was tried. Up to ten a day per account. Don't promise when support will reply.",
  },
  // NOTE: `rules list` / `rules create` were removed deliberately. They
  // recorded internal-traffic exclusion rules that nothing enforces, so
  // the only thing they could actually do was tempt an agent into telling
  // a customer their traffic was being excluded when it wasn't. The /v1
  // endpoints still exist for when enforcement ships; until then the CLI
  // does not advertise the feature. Reinstate both when it is real.
  "subscription": {
    run: misc.subscription,
    usage: "converly subscription",
    flags: [],
    help: "Plan, trial and billing state.",
  },
  "usage": {
    run: misc.usage,
    usage: "converly usage",
    flags: [],
    help: "Current usage against plan limits.",
  },
  "api": {
    run: misc.api,
    usage: "converly api <GET|POST|PATCH|DELETE> <path relative to /api/v1> [--json '<body>'] (DELETE requires --yes)",
    flags: ["json", "yes"],
    help: "Raw API request for anything not covered by a named command. Write /flows, not /v1/flows. A raw DELETE is destructive and requires --yes.",
  },
};

// How many positional arguments (beyond the command words) each command
// accepts. Anything NOT listed takes zero — a stray positional there is a
// mistake, most often a mistyped boolean (`flows create --custom no` leaves
// "no" as a positional), so it's rejected before any request is sent.
const COMMAND_MAX_ARGS = {
  "emails get": 1,
  "emails digest": 1,
  "emails errors": 1,
  "notifications create": 1,
  "notifications update": 2,
  "notifications delete": 2,
  status: 1,
  triggers: 1,
  "sites get": 1,
  "sites update": 1,
  "install snippet": 1,
  "install status": 1,
  "destinations get": 1,
  "destinations connect": 1,
  "destinations conversions": 1,
  "destinations create-conversion": 1,
  "handoffs get": 1,
  "handoffs wait": 1,
  "triggers connect": 1,
  "triggers options": 1,
  actions: 1,
  "flows get": 1,
  "flows update": 1,
  "flows delete": 1,
  "flows validate": 1,
  "flows publish": 1,
  "flows unpublish": 1,
  "events get": 1,
  // A question may arrive unquoted (`docs search cookie banner`); the words
  // are joined back together.
  "docs search": 30,
  "docs read": 1,
  api: 2,
};

function overviewHelp() {
  const lines = [
    `Converly CLI v${VERSION} — conversion tracking for ad platforms.`,
    "",
    "Output: when stdout is piped (agents, scripts) every data command",
    "prints one JSON document to stdout and errors as JSON on stderr. In a",
    "terminal, login, status, whoami, events get, docs, support and errors",
    "print plain sentences instead. --output json|text forces either (env",
    "CONVERLY_OUTPUT works too). Other global flags: --staging (staging",
    "deployment), --api <origin> (custom deployment), --idempotency-key",
    "<key> (pin the key for a POST so an explicit retry can't double-create).",
    "Auth: `converly login`, or set CONVERLY_API_KEY for headless use.",
    "",
    "Before building, get three facts from the user (or the repo): the",
    "website's address, which tool renders the form, and what should count",
    "as the conversion (the submission itself, or something after it).",
    "`converly status` tells you what's missing and what to run next.",
    "",
    "Typical setup sequence (one command per line):",
    "  converly login --signup",
    "  converly status                                  # the ordered checklist — run this first",
    "  converly sites update <site> --domain example.com",
    "  converly triggers                                # find the form tool slug + its setup block",
    "  converly triggers connect typeform --site <site> # ONLY for requires_connection providers, then handoffs wait",
    "  converly destinations connect google-ads --site <site>",
    "  converly handoffs wait <handoff_id>              # human authorizes in browser",
    "  converly destinations conversions google-ads     # let the user pick a conversion",
    "  converly flows create --site <site> --name \"Leads\" --trigger generic-form --destination google-ads --conversion-id <id>",
    "  converly flows validate <flow>                   # read the flow back to the user, get a yes",
    "  converly flows publish <flow>",
    "  converly install snippet <site>                  # then add the tag to the website",
    "  converly events list --limit 10                  # after one real test submission",
    "",
    "Questions: `converly docs search \"<question>\"`. Problems Converly",
    "can't explain: `converly support ... --yes`, once the user agrees.",
    "",
    "Commands:",
  ];
  for (const [name, def] of Object.entries(COMMANDS)) {
    const summary = def.help.split(". ")[0].replace(/\.$/, "");
    lines.push(`  ${name.padEnd(26)} ${summary}.`);
  }
  lines.push("", "Run `converly help <command>` for usage, e.g. `converly help flows create`.");
  return lines.join("\n");
}

function commandHelp(name, def) {
  return [`Usage: ${def.usage}`, "", def.help].join("\n");
}

/** Longest-prefix match of argv words against the registry. */
export function matchCommand(args) {
  for (const wordCount of [2, 1]) {
    if (args.length >= wordCount) {
      const name = args.slice(0, wordCount).join(" ");
      if (COMMANDS[name]) {
        return { def: COMMANDS[name], rest: args.slice(wordCount), name };
      }
    }
  }
  return null;
}

export async function main(argv) {
  const { args, flags, missingValueFlags, invalidBooleanFlags } = parseArgv(argv);

  // Sentences in a terminal, JSON for agents and scripts (see output.js).
  const mode = resolveOutputMode(flags);
  const errorMode = resolveErrorMode(flags);
  const fail = (payload) => {
    process.stderr.write(formatError(payload, { mode: errorMode }));
    process.exitCode = 1;
  };

  if (flags.version || args[0] === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (flags.help || args.length === 0 || args[0] === "help") {
    const helpTarget = args[0] === "help" ? args.slice(1) : args;
    const match = matchCommand(helpTarget);
    process.stdout.write(
      (match ? commandHelp(match.name, match.def) : overviewHelp()) + "\n"
    );
    return;
  }

  // Removed in 1.3.0. Older guides (including the marketingskills Converly
  // guide) still mention it, so say what replaced it instead of
  // "Unknown command".
  if (args[0] === "test-event") {
    fail({
      error: {
        code: "command_removed",
        message:
          "converly test-event was removed. To check tracking, submit the real form on the website once, then run converly events list. converly events get <event_id> shows whether each ad platform accepted it.",
      },
    });
    return;
  }

  const match = matchCommand(args);
  if (!match) {
    fail(
        {
          error: {
            code: "unknown_command",
            message: `Unknown command: ${args.join(" ")}. Run \`converly help\`.`,
          },
        }
    );
    return;
  }

  // Strict flag check: a mistyped flag must fail loudly here, not
  // silently vanish and change what the command does downstream.
  const allowed = new Set([...match.def.flags, ...GLOBAL_FLAGS]);
  const unknown = Object.keys(flags).filter((name) => !allowed.has(name));
  if (unknown.length > 0) {
    const globalList = [...GLOBAL_FLAGS].map((n) => `--${n}`).join(", ");
    const valid =
      match.def.flags.length > 0
        ? `Valid flags for \`converly ${match.name}\` are ${match.def.flags
            .map((n) => `--${n}`)
            .join(", ")}, plus the global ${globalList}.`
        : `\`converly ${match.name}\` takes no flags of its own, just the global ${globalList}.`;
    fail(
        {
          error: {
            code: "unknown_flag",
            message: `Unknown flag${unknown.length > 1 ? "s" : ""}: ${unknown
              .map((n) => `--${n}`)
              .join(", ")}. ${valid}`,
          },
        }
    );
    return;
  }

  // A KNOWN value-taking flag given no value (e.g. `--site` at the end,
  // `--api --staging`) is an error — not a silent `true` that becomes a
  // bogus target like origin "https://true". (Unknown flags were already
  // rejected above; boolean flags never appear here.)
  const realMissing = (missingValueFlags ?? []).filter((n) => allowed.has(n));
  if (realMissing.length > 0) {
    fail(
        {
          error: {
            code: "missing_flag_value",
            message: `Flag${realMissing.length > 1 ? "s" : ""} ${realMissing
              .map((n) => `--${n}`)
              .join(", ")} need${realMissing.length > 1 ? "" : "s"} a value, e.g. \`--${realMissing[0]} <value>\`.`,
          },
        }
    );
    return;
  }

  // A KNOWN boolean flag given a value that isn't exactly true/false is an
  // error, never a silent coercion — this is the guard that stops
  // `--yes=flase` or `--yes=0` from acting as a destructive `true`.
  const realInvalidBool = (invalidBooleanFlags ?? []).filter((f) =>
    allowed.has(f.name)
  );
  if (realInvalidBool.length > 0) {
    fail(
        {
          error: {
            code: "invalid_flag_value",
            message: `Flag${realInvalidBool.length > 1 ? "s" : ""} ${realInvalidBool
              .map((f) => `--${f.name}=${f.value}`)
              .join(", ")} only accept${realInvalidBool.length > 1 ? "" : "s"} true or false.`,
          },
        }
    );
    return;
  }

  if (
    flags.output !== undefined &&
    !OUTPUT_MODES.includes(String(flags.output).toLowerCase())
  ) {
    fail({
      error: {
        code: "invalid_flag_value",
        message: `--output takes json or text, not "${flags.output}".`,
      },
    });
    return;
  }

  // Reject stray positional arguments centrally. Most commands take none;
  // an unexpected one is usually a mistyped boolean (`--custom no` leaves
  // "no" here) and must fail BEFORE any request — never be silently
  // dropped by a handler that reads only args[0].
  const maxArgs = COMMAND_MAX_ARGS[match.name] ?? 0;
  if (match.rest.length > maxArgs) {
    const extra = match.rest.slice(maxArgs);
    fail(
        {
          error: {
            code: "unexpected_argument",
            message:
              `Unexpected argument${extra.length > 1 ? "s" : ""}: ` +
              `${extra.map((a) => JSON.stringify(a)).join(", ")}. ` +
              `Usage: ${match.def.usage}`,
          },
        }
    );
    return;
  }

  try {
    // Inside the error boundary: a malformed --api value must produce a
    // JSON error, not a raw stack trace.
    const origin = resolveOrigin(flags);
    if (typeof flags["idempotency-key"] === "string") {
      setDefaultIdempotencyKey(flags["idempotency-key"]);
    }
    const result = await match.def.run({ args: match.rest, flags, origin });
    process.stdout.write(formatResult(match.name, result, { mode, origin }));
  } catch (err) {
    // Two upstream error shapes exist: the /v1 envelope ({error: {code,
    // message, …}}) and delivery pass-throughs where `error` is a bare
    // STRING code with user_message/hint as siblings (e.g. the Google Ads
    // conversions proxy). Spreading a string produces {"0":"g","1":"o"…}
    // and silently DROPS the helpful copy — found live in the Google Ads
    // cosplay round.
    let error;
    if (err instanceof ApiError) {
      const body = err.body ?? {};
      const apiErr = body.error;
      if (apiErr && typeof apiErr === "object") {
        // Spread the server fields FIRST, then set status — so a stray
        // `status` in the server body can't override the real HTTP status.
        error = { ...apiErr, status: err.status };
      } else {
        error = {
          status: err.status,
          code: typeof apiErr === "string" ? apiErr : "api_error",
          message: body.user_message ?? body.message ?? err.message,
        };
      }
      if (body.user_message && !error.user_message && error.message !== body.user_message) {
        error.user_message = body.user_message;
      }
      if (body.hint && !error.hint) error.hint = body.hint;
      // Some refusals (support limit, missing yes) answer with the server's
      // assistant_guidance and no error envelope. Keep it for agents.
      if (body.assistant_guidance && !error.assistant_guidance) {
        error.assistant_guidance = body.assistant_guidance;
      }
      // A CLIENT-classified failure (reauth_required, credentials_changed)
      // is authoritative over the server body the ApiError was built from —
      // its code/message must not be masked by the server's 401 payload.
      if (err.code) {
        error.code = err.code;
        if (err.message) error.message = err.message;
      }
    } else {
      error = {
        code:
          err.code ??
          (err instanceof AuthMissingError ? "not_logged_in" : "cli_error"),
        message: err.message,
      };
    }
    // The CLIENT's transport-level classification is AUTHORITATIVE for these
    // control fields — never inherit them from the server's error body,
    // which could contradict (e.g. a PATCH 5xx whose body says
    // `retryable:true`). Strip any the server echoed via the `...apiErr`
    // spread, then set purely from the thrown error, so a non-idempotent
    // PATCH can never surface as retryable and a POST's recovery key is
    // never dropped.
    delete error.retryable;
    delete error.idempotency_key;
    delete error.outcome_uncertain;
    delete error.retry_after;
    if (err.idempotencyKey) error.idempotency_key = err.idempotencyKey;
    if (err.retryable) error.retryable = true;
    if (err.retryAfter !== undefined && err.retryAfter !== null) {
      error.retry_after = err.retryAfter;
    }
    if (err.outcomeUncertain) {
      error.outcome_uncertain = true;
      // Force our check-state hint over any server-supplied one.
      if (err.retryHint) error.hint = err.retryHint;
    }
    // Say it the way a CLI user types it: --allow-real, not
    // allow_real_conversion; `converly login --staging` on staging.
    let errorOrigin = null;
    try {
      errorOrigin = resolveOrigin(flags);
    } catch {
      // A malformed --api is the error being reported; leave wording alone.
    }
    const payload = {
      error: translateError(error, {
        // With --json the body carries every field, so naming a flag
        // (--site for site_id) would suggest a fix that changes nothing.
        commandFlags: flags.json !== undefined ? [] : match.def.flags,
        origin: errorOrigin,
      }),
    };
    if (err.handoff) payload.handoff = err.handoff;
    fail(payload);
  }
}
