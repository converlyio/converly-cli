import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import * as consent from "../src/commands/consent.js";
import { main, matchCommand, parseArgv } from "../src/main.js";
import { apiRequest, ApiError, setDefaultIdempotencyKey } from "../src/http.js";
import { formatResult } from "../src/output.js";

const origin = "https://app.converly.io";
const current = {
  site_id: "site_test",
  consent_settings: { rev: 7, integration: "cookieyes", banner_missing: "hold", strict: false },
  consent_detection: null,
  published_config: { state: "live" },
  banners: [{ id: "cookieyes", name: "CookieYes", detected: true,
    enable_explanation: "Enable consequences from the catalogue.", disable_explanation: "Disable consequences from the catalogue." }],
};
const context = (flags = {}) => ({ args: ["site_test"], flags, origin });

function mockApi(t, before = current, write = () => new Response(JSON.stringify(current))) {
  const original = process.env.CONVERLY_API_KEY;
  process.env.CONVERLY_API_KEY = "test-only-placeholder";
  t.after(() => {
    if (original === undefined) delete process.env.CONVERLY_API_KEY;
    else process.env.CONVERLY_API_KEY = original;
    setDefaultIdempotencyKey(null);
  });
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    seen.push({ path: url.pathname, ...options, body: options.body && JSON.parse(options.body) });
    return options.method === "GET" ? new Response(JSON.stringify(before)) : write();
  });
  return seen;
}

async function runMain(t, argv) {
  let stdout = "", stderr = "";
  const exitCode = process.exitCode;
  const out = t.mock.method(process.stdout, "write", (s) => { stdout += s; return true; });
  const err = t.mock.method(process.stderr, "write", (s) => { stderr += s; return true; });
  process.exitCode = 0;
  try {
    await main([...argv, "--output", "json"]);
    return { stdout, stderr, code: process.exitCode };
  } finally {
    process.exitCode = exitCode;
    out.mock.restore();
    err.mock.restore();
  }
}

test("all consent commands are registered and get preserves the complete response", async (t) => {
  for (const operation of ["get", "enable", "settings", "disable"]) {
    assert.equal(matchCommand(["consent", operation]).def.run, consent[operation]);
  }
  const seen = mockApi(t);
  const result = await consent.get(context());
  assert.deepEqual(result, current);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].path, "/api/v1/sites/site_test/consent-settings");
  assert.equal(seen[0].body, undefined);
  assert.equal(seen[0].headers["If-Match"], undefined);
});

test("enable reads the revision, records yes and does not claim response replay protection", async (t) => {
  const seen = mockApi(t);
  setDefaultIdempotencyKey("test-replay-key");
  const result = await runMain(t, ["consent", "enable", "site_test", "--integration", "cookieyes", "--yes"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), current);
  assert.deepEqual(seen.map((r) => r.method), ["GET", "POST"]);
  assert.equal(seen[1].path, "/api/v1/sites/site_test/consent-settings/enable");
  assert.equal(seen[1].headers["If-Match"], '"7"');
  assert.equal(seen[1].headers["Idempotency-Key"], undefined);
  assert.deepEqual(seen[1].body, { integration: "cookieyes", confirmed_with_user: true });
});

test("enable prompts with returned consequences and unseen banners need a second yes", async (t) => {
  const seen = mockApi(t, { ...current, banners: [{ ...current.banners[0], detected: false }] });
  const prompts = [];
  await consent.enable({ ...context({ integration: "cookieyes" }), confirm: async (...args) => { prompts.push(args); return true; } });
  assert.equal(prompts.length, 2);
  assert.ok(prompts[0][0].startsWith(current.banners[0].enable_explanation));
  assert.equal(prompts[0][1], "--yes");
  assert.equal(prompts[1][1], "--banner-confirmed");
  assert.equal(seen[1].body.banner_confirmed, true);
});

test("--yes alone still requires unseen-banner confirmation", async (t) => {
  const seen = mockApi(t, { ...current, banners: [{ ...current.banners[0], detected: false }] });
  let prompts = 0;
  const result = await consent.enable({ ...context({ integration: "cookieyes", yes: true }), confirm: async (_question, flag) => {
    prompts++;
    assert.equal(flag, "--banner-confirmed");
    return false;
  } });
  assert.equal(prompts, 1);
  assert.equal(result.cancelled, true);
  assert.equal(seen.length, 1);
});

test("both explicit confirmations allow unseen-banner enable without prompting", async (t) => {
  const seen = mockApi(t, { ...current, banners: [{ ...current.banners[0], detected: false }] });
  await consent.enable({ ...context({ integration: "cookieyes", yes: true, "banner-confirmed": true }), confirm: () => assert.fail("unexpected prompt") });
  assert.equal(seen[1].body.banner_confirmed, true);
});

test("declining enable or disable sends no write and asks only once", async (t) => {
  const seen = mockApi(t);
  for (const operation of ["enable", "disable"]) {
    let prompts = 0;
    const result = await consent[operation]({ ...context({ integration: "cookieyes", "banner-confirmed": true }), confirm: async (question) => {
      prompts++;
      assert.match(question, /consequences from the catalogue/);
      return false;
    } });
    assert.equal(result.cancelled, true);
    assert.equal(prompts, 1);
  }
  assert.ok(seen.every((r) => r.method === "GET"));
});

test("disable records confirmation and uses the read revision", async (t) => {
  const seen = mockApi(t);
  await consent.disable(context({ yes: true }));
  assert.equal(seen[1].path, "/api/v1/sites/site_test/consent-settings/disable");
  assert.equal(seen[1].method, "POST");
  assert.equal(seen[1].headers["If-Match"], '"7"');
  assert.deepEqual(seen[1].body, { confirmed_with_user: true });
});

test("settings sends only supplied fields and preserves revision zero", async (t) => {
  const seen = mockApi(t, { ...current, consent_settings: { ...current.consent_settings, rev: 0, gpc_mode: "legacy" } });
  const result = await runMain(t, ["consent", "settings", "site_test", "--banner-missing", "hold"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(seen[1].method, "PUT");
  assert.equal(seen[1].path, seen[0].path);
  assert.equal(seen[1].headers["If-Match"], '"0"');
  assert.deepEqual(seen[1].body, { banner_missing: "hold" });
  for (const mode of ["off", "on"]) {
    const result = await runMain(t, ["consent", "settings", "site_test", "--banner-missing", "send", "--gpc-mode", mode]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(seen.at(-1).body, { banner_missing: "send", gpc_mode: mode });
  }
});

test("settings never copies strict into a request even if passed directly to the handler", async (t) => {
  const seen = mockApi(t);
  for (const strict of ["true", "false", true, false]) {
    await consent.settings(context({ strict, "gpc-mode": "on" }));
    assert.deepEqual(seen.at(-1).body, { gpc_mode: "on" });
  }
});

test("CLI refuses strict and legacy before sending any requests", async (t) => {
  const seen = mockApi(t);
  for (const flags of [["--strict", "true"], ["--strict", "false"], ["--strict=true"], ["--strict=false"]]) {
    const result = await runMain(t, ["consent", "settings", "site_test", "--gpc-mode", "on", ...flags]);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stderr).error.code, "unknown_flag");
  }
  for (const flags of [["--gpc-mode", "legacy"], ["--gpc-mode=legacy"]]) {
    const result = await runMain(t, ["consent", "settings", "site_test", "--banner-missing", "hold", ...flags]);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stderr).error.message, "--gpc-mode must be off or on.");
  }
  assert.equal(seen.length, 0);
});

test("consent help offers only supported settings and requires the user's yes", async (t) => {
  const settings = await runMain(t, ["help", "consent", "settings"]);
  assert.match(settings.stdout, /\[--gpc-mode off\|on\]/);
  assert.doesNotMatch(settings.stdout, /strict|legacy/);
  for (const operation of ["enable", "disable"]) {
    const result = await runMain(t, ["help", "consent", operation]);
    assert.match(result.stdout, /Ask the user and get their yes before enabling or disabling\./);
  }
  const event = await runMain(t, ["help", "events", "get"]);
  assert.match(event.stdout, /The choice lives on the Consent tab in the website’s settings\./);
});

test("invalid settings fail before any request", async (t) => {
  const seen = mockApi(t);
  for (const flags of [{}, { strict: "true" }, { strict: "false" }, { "gpc-mode": "legacy" }, { "gpc-mode": "yes" }, { "banner-missing": "allow" }]) {
    await assert.rejects(consent.settings(context(flags)));
  }
  assert.equal(seen.length, 0);
});

test("CLI rejects unknown fields, invalid booleans and extra arguments before requests", async (t) => {
  const seen = mockApi(t);
  for (const argv of [
    ["settings", "site_test", "--integration", "cookieyes"],
    ["settings", "site_test", "--enforce-override", "off"],
    ["settings", "site_test", "--onetrust-groups", "x"],
    ["settings", "site_test", "--strict"],
    ["enable", "site_test", "--integration", "cookieyes", "--yes=flase"],
    ["enable", "site_test", "--integration", "cookieyes", "--banner-confirmed=no"],
    ["get", "site_test", "extra"],
  ]) {
    const result = await runMain(t, ["consent", ...argv]);
    assert.equal(result.code, 1);
    assert.ok(JSON.parse(result.stderr).error);
  }
  assert.equal(seen.length, 0);
  assert.equal(parseArgv(["--banner-confirmed=false"]).flags["banner-confirmed"], false);
});

test("missing or unsafe site IDs and missing integration send no requests", async (t) => {
  const seen = mockApi(t);
  for (const operation of ["get", "enable", "settings", "disable"]) {
    for (const args of [[], ["../sites/other"], ["%2e%2e"]]) {
      await assert.rejects(consent[operation]({ ...context({ integration: "cookieyes", yes: true, "gpc-mode": "on" }), args }));
    }
  }
  await assert.rejects(consent.enable(context({ yes: true })));
  assert.equal(seen.length, 0);
});

test("an unsupported banner cannot be enabled", async (t) => {
  const seen = mockApi(t);
  await assert.rejects(consent.enable(context({ integration: "unlisted", yes: true, "banner-confirmed": true })), /not listed/);
  assert.equal(seen.length, 1);
});

for (const revision of [undefined, null, -1, 1.2, "7", Number.MAX_SAFE_INTEGER + 1]) {
  test(`invalid read revision ${revision} prevents every consent write`, async (t) => {
    const seen = mockApi(t, { ...current, consent_settings: { rev: revision } });
    for (const operation of ["enable", "settings", "disable"]) {
      await assert.rejects(consent[operation](context({ integration: "cookieyes", yes: true, "gpc-mode": "off" })), /No change was sent/);
    }
    assert.ok(seen.every((r) => r.method === "GET"));
  });
}

for (const status of [400, 403, 409, 412, 428]) {
  test(`server refusal ${status} is preserved and never repeated`, async (t) => {
    const body = { error: { code: "server_refusal", message: "The server's explanation." } };
    const seen = mockApi(t, current, () => new Response(JSON.stringify(body), { status }));
    await assert.rejects(consent.enable(context({ integration: "cookieyes", yes: true })), (e) => {
      assert.ok(e instanceof ApiError);
      assert.equal(e.status, status);
      assert.deepEqual(e.body, body);
      assert.equal(e.retryable, undefined);
      return true;
    });
    assert.equal(seen.length, 2);
  });
}

for (const failure of ["transport", "server", "invalid-json"]) {
  test(`uncertain ${failure} save gives no repeat-write advice`, async (t) => {
    const seen = mockApi(t, current, () => {
      if (failure === "transport") throw new Error("Test connection lost");
      if (failure === "invalid-json") return new Response("not-json");
      return new Response(JSON.stringify({ error: { message: "Test server unavailable." } }), { status: 502 });
    });
    for (const argv of [["enable", "--integration", "cookieyes", "--yes"], ["disable", "--yes"], ["settings", "--gpc-mode", "off"]]) {
      const [operation, ...flags] = argv;
      const result = await runMain(t, ["consent", operation, "site_test", ...flags]);
      const error = JSON.parse(result.stderr).error;
      assert.equal(result.code, 1);
      assert.equal(error.outcome_uncertain, true);
      assert.equal(error.retryable, undefined);
      assert.equal(error.idempotency_key, undefined);
      assert.match(error.hint, /Read the current consent settings/);
    }
    assert.equal(seen.length, 6);
  });
}

test("pending save, history warning and setup removal instructions pass through unchanged", async (t) => {
  const saved = { ...current, published_config: { state: "pending" }, history_recorded: false,
    setup: { line: "Remove the extra setup.", value: "example setting", guide_url: "https://help.converly.io/example" },
    assistant_guidance: { code: "consent_disable", text: "Saved. History was not recorded. Do not repeat the change." } };
  const seen = mockApi(t, current, () => new Response(JSON.stringify(saved)));
  const result = await consent.disable(context({ yes: true }));
  for (const mode of ["text", "json"]) assert.deepEqual(JSON.parse(formatResult("consent disable", result, { mode })), saved);
  assert.equal(seen.length, 2);
});

test("unrelated POST and PATCH failures retain their existing retry behavior", async (t) => {
  const seen = mockApi(t, current, () => new Response("{}", { status: 502 }));
  setDefaultIdempotencyKey("test-replay-key");
  await assert.rejects(apiRequest(origin, "POST", "/flows", { body: {} }), (error) => {
    assert.equal(error.retryable, true);
    assert.equal(error.idempotencyKey, "test-replay-key");
    assert.equal(error.outcomeUncertain, undefined);
    return true;
  });
  assert.equal(seen[0].headers["Idempotency-Key"], "test-replay-key");
  assert.equal(seen[0].headers["If-Match"], undefined);
  await assert.rejects(apiRequest(origin, "PATCH", "/flows/flow_test", { body: {} }), (error) => {
    assert.equal(error.retryable, undefined);
    assert.equal(error.outcomeUncertain, true);
    return true;
  });
});

test("noninteractive confirmation refuses instead of reading piped input", async () => {
  await assert.rejects(consent.confirmChange("Enable?", "--yes", { input: { isTTY: false }, output: { isTTY: true } }), /Ask the user first.*--yes/);
  await assert.rejects(consent.confirmChange("Installed?", "--banner-confirmed", { input: { isTTY: true }, output: { isTTY: false } }), /--banner-confirmed/);
});

test("terminal confirmation accepts only yes and closes safely on end of input", async () => {
  for (const [answer, expected] of [["YES\n", true], [" y \n", true], ["no\n", false], ["\n", false], ["maybe\n", false], [null, false]]) {
    const input = new PassThrough();
    const output = new PassThrough();
    input.isTTY = output.isTTY = true;
    let prompt = "";
    output.on("data", (d) => { prompt += d; });
    const pending = consent.confirmChange("Enable CookieYes?", "--yes", { input, output });
    if (answer === null) input.end();
    else input.write(answer);
    assert.equal(await pending, expected);
    assert.match(prompt, /Enable CookieYes\?/);
    input.destroy();
    output.destroy();
  }
});
