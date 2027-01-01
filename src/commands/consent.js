import { createInterface } from "node:readline";
import { apiRequest } from "../http.js";
import { assertIdSegment } from "./ids.js";

// Prompts go to stderr so stdout remains one JSON document for callers.
export async function confirmChange(question, flag, { input = process.stdin, output = process.stderr } = {}) {
  if (!input.isTTY || !output.isTTY) {
    throw new Error(`User confirmation is required. Ask the user first, then pass ${flag} only if they agree.`);
  }
  const rl = createInterface({ input, output });
  try {
    return await new Promise((resolve) => {
      rl.once("close", () => resolve(false));
      rl.once("SIGINT", () => resolve(false));
      rl.question(`${question} [y/N] `, (answer) => resolve(/^(y|yes)$/i.test(answer.trim())));
    });
  } finally {
    rl.close();
  }
}

const cancelled = () => ({ cancelled: true, message: "No consent settings were changed." });

function pathFor(args) {
  return `/sites/${assertIdSegment(args[0], "site id")}/consent-settings`;
}

function revisionOf(current) {
  const revision = current?.consent_settings?.rev;
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new Error("The current consent settings could not be read safely. No change was sent.");
  }
  return `"${revision}"`;
}

export async function get({ args, origin }) {
  return apiRequest(origin, "GET", pathFor(args));
}

export async function enable({ args, flags, origin, confirm = confirmChange }) {
  const path = pathFor(args);
  if (typeof flags.integration !== "string" || !flags.integration.trim()) {
    throw new Error("Choose a banner with --integration. Run converly consent get <site_id> to see the available integrations.");
  }
  const current = await apiRequest(origin, "GET", path);
  const ifMatch = revisionOf(current);
  const banner = current.banners?.find((item) => item.id === flags.integration);
  if (!banner) {
    throw new Error("Choose an integration returned by converly consent get <site_id>. If your banner is not listed, ask Converly support to add it.");
  }
  if (flags.yes !== true && !await confirm(
    `${banner.enable_explanation}\nEnable ${banner.name}?`, "--yes"
  )) return cancelled();

  let bannerConfirmed = flags["banner-confirmed"] === true;
  if (banner.detected !== true && !bannerConfirmed) {
    bannerConfirmed = await confirm(
      `Converly has not seen ${banner.name} on this website. Is it installed on this website?`, "--banner-confirmed"
    );
    if (!bannerConfirmed) return cancelled();
  }
  return apiRequest(origin, "POST", `${path}/enable`, {
    ifMatch,
    body: { integration: banner.id, confirmed_with_user: true, ...(bannerConfirmed && { banner_confirmed: true }) },
  });
}

export async function settings({ args, flags, origin }) {
  const path = pathFor(args);
  const body = {};
  for (const [flag, key, choices] of [
    ["banner-missing", "banner_missing", ["hold", "send"]],
    ["gpc-mode", "gpc_mode", ["off", "on", "legacy"]],
    ["strict", "strict", ["true", "false"]],
  ]) {
    if (flags[flag] === undefined) continue;
    if (!choices.includes(flags[flag])) throw new Error(`--${flag} must be ${choices.join(" or ")}.`);
    body[key] = flag === "strict" ? flags[flag] === "true" : flags[flag];
  }
  if (Object.keys(body).length === 0) {
    throw new Error("Choose at least one setting with --banner-missing, --gpc-mode or --strict.");
  }
  const current = await apiRequest(origin, "GET", path);
  return apiRequest(origin, "PUT", path, { ifMatch: revisionOf(current), body });
}

export async function disable({ args, flags, origin, confirm = confirmChange }) {
  const path = pathFor(args);
  const current = await apiRequest(origin, "GET", path);
  const ifMatch = revisionOf(current);
  const banner = current.banners?.find((item) => item.id === current.consent_settings.integration);
  if (flags.yes !== true && !await confirm(
    [banner?.disable_explanation, "Disable the cookie consent integration?"].filter(Boolean).join("\n"), "--yes"
  )) return cancelled();
  return apiRequest(origin, "POST", `${path}/disable`, { ifMatch, body: { confirmed_with_user: true } });
}
