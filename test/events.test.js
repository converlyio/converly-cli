import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
    "Conversion evt_consent\nStatus: No consent\nNo consent is not a failure.\n\n• Meta: No consent\n• Google Analytics: No consent\n");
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

const { boards } = JSON.parse(readFileSync(new URL("./fixtures/consent-boards.json", import.meta.url), "utf8"));
for (const [name, board] of Object.entries(boards)) {
  test(`the ${name} board survives CLI list and detail with its consent fields intact`, async (t) => {
    const body = { id: `evt_${name}`, ...board };
    const fetchMock = mockResponse(t, body);
    const result = await get({ args: [body.id], origin: PROD_ORIGIN });
    assert.deepEqual(result, body);
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.deepEqual(JSON.parse(formatResult("events get", result, { mode: "json" })), body);
    const text = formatResult("events get", result, { mode: "text", stream: { isTTY: false } });
    assert.ok(text.includes(body.id));
    assert.ok(text.includes(`Status: ${body.status === "no_consent" ? "No consent" : body.status}`));
    if (body.consent_note) assert.ok(text.includes(body.consent_note.sentence));
    if (body.consent) assert.match(text, /Cookie consent\n/);
    else assert.doesNotMatch(text, /Cookie consent\n/);
    assert.match(text, /Field states\n/);
    assert.doesNotMatch(text, /✗|Reason code:/);
    fetchMock.mock.mockImplementation(async () => new Response(JSON.stringify({ data: [body], has_more: false })));
    const listed = await matchCommand(["events", "list"]).def.run({ flags: {}, origin: PROD_ORIGIN });
    for (const mode of ["text", "json"]) {
      assert.deepEqual(JSON.parse(formatResult("events list", listed, { mode })), { data: [body], has_more: false });
    }
  });
}

test("text preserves the server's note verbatim and labels every field state", () => {
  const sentence = "The visitor declined cookies, so this conversion was not sent.";
  const result = { ...event, consent_note: { sentence, help_url: "https://help.converly.io/example" },
    consent: { provider: "cookieyes", marketing: "d", analytics: "u", read_from: "both" },
    field_states: { name: "not_collected", email: "removed", phone: "not_on_form", ip: "collected", click_ids: "not_collected" } };
  const output = formatResult("events get", result, { mode: "text" });
  for (const line of [sentence, "https://help.converly.io/example", "Provider: cookieyes", "Marketing: Denied", "Analytics: Unknown", "Read from: Cookie banner and Google Consent Mode", "Name: Not collected", "Email: Removed", "Phone: Not on form", "IP address: Collected", "Click IDs: Not collected"]) {
    assert.ok(output.includes(line), line);
  }
});

test("mixed browser and server outcomes remain visible, including a real failure beside no consent", () => {
  for (const [server, client, expected] of [
    ["skipped_no_consent", "error", "✗ Meta: error"],
    ["failed", "skipped_no_consent", "✗ Meta: failed"],
    ["success", "skipped_no_consent", "✓ Meta: success"],
    ["skipped_no_consent", "fired", "✓ Meta: fired"],
  ]) {
    const output = formatResult("events get", { id: "evt_mixed", actions: [{ integration_id: "meta", server_status: server, client_status: client }] }, { mode: "text", stream: { isTTY: false } });
    assert.ok(output.includes(expected));
    assert.ok(output.includes(`Server: ${server === "skipped_no_consent" ? "No consent" : server}`));
    assert.ok(output.includes(`Browser: ${client === "skipped_no_consent" ? "No consent" : client}`));
    assert.match(output, /No consent is not a failure/);
  }
});

test("missing or malformed consent cannot hide a conversion", () => {
  for (const consent of [undefined, null, "bad", [], { received_invalid: true }, { marketing: { toString: null }, analytics: [], read_from: {} }]) {
    const result = { id: "evt_kept", status: "recorded", consent, consent_note: { sentence: {} }, field_states: { email: { toString: null } } };
    assert.match(formatResult("events get", result, { mode: "text" }), /Conversion evt_kept\nStatus: recorded/);
    assert.deepEqual(JSON.parse(formatResult("events get", result, { mode: "json" })), JSON.parse(JSON.stringify(result)));
  }
});
