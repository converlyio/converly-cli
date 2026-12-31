import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgv, matchCommand } from "../src/main.js";
import { get } from "../src/commands/events.js";
import { PROD_ORIGIN } from "../src/config.js";
import { formatResult, hasKnownReason, withReasons } from "../src/output.js";

const event = {
  id: "evt_consent",
  status: "no_consent",
  actions: [
    { integration_id: "meta", server_status: "skipped_no_consent", client_status: "skipped_no_consent" },
    { integration_id: "google-analytics", client_status: "skipped_no_consent" },
  ],
};

function mockResponse(t, body) {
  const original = process.env.CONVERLY_API_KEY;
  process.env.CONVERLY_API_KEY = "test-only-placeholder";
  t.after(() => {
    if (original === undefined) delete process.env.CONVERLY_API_KEY;
    else process.env.CONVERLY_API_KEY = original;
  });
  return t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  }));
}

test("events list accepts --status no_consent and preserves the returned rows", async (t) => {
  const body = { data: [event, { id: "evt_old", status: "recorded" }], has_more: false };
  const fetchMock = mockResponse(t, body);
  const { args, flags } = parseArgv(["events", "list", "--status", "no_consent"]);
  const command = matchCommand(args);
  assert.ok(command.def.flags.includes("status"));
  const result = await command.def.run({ flags, origin: PROD_ORIGIN });
  assert.equal(fetchMock.mock.callCount(), 1);
  const [url, options] = fetchMock.mock.calls[0].arguments;
  assert.equal(url.pathname, "/api/v1/events");
  assert.equal(url.searchParams.get("status"), "no_consent");
  assert.equal(options.method, "GET");
  assert.deepEqual(result, body);
  for (const mode of ["json", "text"]) {
    assert.equal(formatResult("events list", result, { mode, origin: PROD_ORIGIN }), JSON.stringify(body, null, 2) + "\n");
  }
});

test("events get preserves consent statuses without adding a failure reason or looking up sites", async (t) => {
  const body = { ...event, site_key: "site_key_test" };
  const fetchMock = mockResponse(t, body);
  const result = await get({ args: [event.id], origin: PROD_ORIGIN });
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(fetchMock.mock.calls[0].arguments[0].pathname, "/api/v1/events/evt_consent");
  assert.deepEqual(result, body);
  assert.equal(hasKnownReason(body), false);
  assert.deepEqual(withReasons(body), body);
  assert.equal(formatResult("events get", result, { mode: "json", origin: PROD_ORIGIN }), JSON.stringify(body, null, 2) + "\n");
});

test("events get text uses the exact No consent label for the row and either leg", () => {
  assert.equal(formatResult("events get", event, { mode: "text", stream: { isTTY: false } }),
    "Conversion evt_consent\nStatus: No consent\n\n• Meta: No consent\n• Google Analytics: No consent\n");
});

test("No consent keeps the recorded row's neutral styling and uses a neutral destination marker", () => {
  const options = { mode: "text", stream: { isTTY: true }, env: {} };
  const output = formatResult("events get", event, options);
  const recorded = formatResult("events get", { ...event, status: "recorded" }, options);
  assert.equal(output.split("\n")[1], recorded.split("\n")[1].replace("recorded", "No consent"));
  assert.ok(output.includes("\u001b[2m•\u001b[0m Meta: No consent"));
  assert.doesNotMatch(output, /\u001b\[(31|32|33)m/);
});

test("a consent result leaves existing delivery failures and their reasons unchanged", () => {
  const result = withReasons({
    ...event,
    status: "failed",
    actions: [...event.actions, {
      integration_id: "google-ads", server_status: "failed", error_code: "delivery_unavailable",
    }],
  });
  assert.equal(hasKnownReason(result), true);
  assert.equal("reason" in result.actions[0], false);
  const output = formatResult("events get", result, { mode: "text", stream: { isTTY: false } });
  assert.match(output, /Status: failed\n/);
  assert.match(output, /✗ Google Ads: failed\n/);
  assert.ok(output.includes(result.actions[2].reason));
});
