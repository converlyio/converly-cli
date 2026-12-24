import { test } from "node:test";
import assert from "node:assert/strict";
import { main, COMMANDS, parseArgv } from "../src/main.js";
import { setDefaultIdempotencyKey } from "../src/http.js";

async function run(args, response = { id: "ntf_test", deleted: true }, status = 200, output = "json") {
  const seen = [];
  const oldFetch = globalThis.fetch, oldWrite = process.stdout.write, oldError = process.stderr.write;
  const oldKey = process.env.CONVERLY_API_KEY, oldCode = process.exitCode;
  let out = "", err = "";
  process.env.CONVERLY_API_KEY = "unit-test-credential";
  process.exitCode = 0;
  globalThis.fetch = async (url, options) => {
    seen.push({ url: String(url), method: options.method, headers: options.headers, body: options.body ? JSON.parse(options.body) : null });
    return new Response(JSON.stringify(response), { status, headers: { "content-type": "application/json" } });
  };
  process.stdout.write = value => { out += value; return true; };
  process.stderr.write = value => { err += value; return true; };
  try { await main([...args, "--output", output]); return { seen, out, err, code: process.exitCode }; }
  finally { globalThis.fetch = oldFetch; process.stdout.write = oldWrite; process.stderr.write = oldError; process.exitCode = oldCode; if (oldKey === undefined) delete process.env.CONVERLY_API_KEY; else process.env.CONVERLY_API_KEY = oldKey; setDefaultIdempotencyKey(null); }
}

test("all six email commands send the documented request and preserve JSON output", async () => {
  const cases = [
    [["emails", "get", "site_test"], "GET", "/emails", null],
    [["emails", "digest", "site_test", "--frequency", "daily"], "PUT", "/emails/digest", { frequency: "daily" }],
    [["emails", "errors", "site_test", "--mode", "instant", "--to", "one@example.com,two@example.com"], "PUT", "/emails/errors", { mode: "instant", recipients: ["one@example.com", "two@example.com"] }],
    [["notifications", "create", "site_test", "--name", "Quiet", "--flow", "any", "--operator", "fewer", "--threshold", "3", "--period", "weekday", "--idempotency-key", "same-create"], "POST", "/emails/notifications", { name: "Quiet", flow_id: "any", operator: "fewer", threshold: 3, period: "weekday" }],
    [["notifications", "update", "site_test", "ntf_test", "--off"], "PATCH", "/emails/notifications/ntf_test", { enabled: false }],
    [["notifications", "delete", "site_test", "ntf_test"], "DELETE", "/emails/notifications/ntf_test", null],
  ];
  for (const [args, method, suffix, body] of cases) {
    const result = await run(args);
    assert.equal(result.code, 0, result.err);
    assert.equal(result.seen.length, 1);
    assert.equal(result.seen[0].method, method);
    assert.ok(result.seen[0].url.endsWith("/sites/site_test" + suffix));
    assert.deepEqual(result.seen[0].body, body);
    assert.deepEqual(JSON.parse(result.out), { id: "ntf_test", deleted: true });
    assert.equal(result.seen[0].headers["User-Agent"], "converly-cli/1.4.0");
    if (method === "POST") assert.equal(result.seen[0].headers["Idempotency-Key"], "same-create");
  }
});
for (const output of ["json", "text"]) {
  for (const operation of ["create", "update", "get"]) {
    test(`whole-site ${operation} forwards its request and preserves account/site wording in ${output} output`, async () => {
      const body = { name: "Website volume", flow_id: "site", operator: "fewer", threshold: 5, period: "day" };
      const cases = {
        create: { args: ["notifications", "create", "site_test", "--name", body.name, "--flow", "site", "--operator", "fewer", "--threshold", "5", "--period", "day", "--idempotency-key", "whole-site-create"], method: "POST", suffix: "/emails/notifications", body },
        update: { args: ["notifications", "update", "site_test", "ntf_test", "--flow", "site"], method: "PATCH", suffix: "/emails/notifications/ntf_test", body: { flow_id: "site" } },
        get: { args: ["emails", "get", "site_test"], method: "GET", suffix: "/emails", body: null },
      };
      const command = cases[operation];
      // The API owns live-site counting. The CLI must preserve its supplied
      // wording when a second site is added and then removed.
      for (const label of ["This whole account", "This whole site", "This whole account"]) {
        const notification = { ...body, id: "ntf_test", site_id: "site_test", flow_name: null, recipients: ["person@example.com"], enabled: true, paused: false, sentence: `${label} gets fewer than 5 conversions a day`, schedule: "Checked every night, for the day that just ended, UTC.", created_at: "2026-12-24T00:00:00.000Z", updated_at: "2026-12-24T00:00:00.000Z" };
        const response = operation === "get" ? { timezone: "UTC", timezone_label: "UTC", digest: { frequency: "weekly", recipients: notification.recipients, schedule: "Fridays at 3:00 PM UTC" }, errors: { mode: "instant", recipients: notification.recipients }, notifications: [notification] } : notification;
        const result = await run(command.args, response, operation === "create" ? 201 : 200, output);
        assert.equal(result.code, 0, result.err);
        assert.equal(result.seen.length, 1);
        assert.equal(result.seen[0].method, command.method);
        assert.ok(result.seen[0].url.endsWith("/sites/site_test" + command.suffix));
        assert.deepEqual(result.seen[0].body, command.body);
        assert.deepEqual(JSON.parse(result.out), response);
        assert.equal(result.err, "");
        if (operation === "create") assert.equal(result.seen[0].headers["Idempotency-Key"], "whole-site-create");
      }
    });
  }
}
test("updates without --flow leave the saved whole-site choice to the API", async () => {
  for (const [flags, body] of [
    [["--name", "Renamed"], { name: "Renamed" }],
    [["--to", "other@example.com"], { recipients: ["other@example.com"] }],
    [["--off"], { enabled: false }], [["--on"], { enabled: true }],
    [["--operator", "more"], { operator: "more" }],
    [["--threshold", "7"], { threshold: 7 }], [["--period", "week"], { period: "week" }],
  ]) {
    const response = { id: "ntf_test", flow_id: "site", ...body };
    const result = await run(["notifications", "update", "site_test", "ntf_test", ...flags], response);
    assert.equal(result.code, 0, result.err);
    assert.equal(result.seen.length, 1);
    assert.deepEqual(result.seen[0].body, body);
    assert.deepEqual(JSON.parse(result.out), response);
  }
});
test("recipient replacement and on/off flags never silently change their meaning", async () => {
  assert.equal(parseArgv(["--off"]).flags.off, true);
  for (const [flag, enabled] of [["--on", true], ["--off", false], ["--on=false", false], ["--off=false", true]]) {
    const result = await run(["notifications", "update", "site_test", "ntf_test", flag, "--to="]);
    assert.deepEqual(result.seen[0].body, { enabled, recipients: [] });
  }
  for (const extra of [["--on", "--off"], ["--off=flase"], ["--threshold", "3oops"], ["--threshold", "1.5"]]) {
    const result = await run(["notifications", "update", "site_test", "ntf_test", ...extra]);
    assert.equal(result.code, 1); assert.equal(result.seen.length, 0);
  }
});
test("email commands preserve the API's error wording and do not report success", async () => {
  const message = "You can't add more notifications to this website.";
  const result = await run(["notifications", "create", "site_test", "--name", "Quiet"], { error: { code: "notification_limit", message } }, 409);
  assert.equal(result.code, 1); assert.equal(result.out, "");
  assert.equal(JSON.parse(result.err).error.message, message);
  assert.equal(JSON.parse(result.err).error.code, "notification_limit");
  assert.equal(result.seen.length, 1);
});
test("help documents recipients, defaults, enums, request keys and the real commands", async () => {
  for (const name of ["emails get", "emails digest", "emails errors", "notifications create", "notifications update", "notifications delete"]) {
    const result = await run(["help", ...name.split(" ")]);
    assert.ok(result.out.includes(COMMANDS[name].usage)); assert.equal(result.seen.length, 0);
    assert.doesNotMatch(COMMANDS[name].help, /rules|alerts/i);
  }
  assert.match(COMMANDS["emails digest"].help, /Without --to the list stays the same/);
  assert.match(COMMANDS["notifications create"].help, /signed-in person/);
  assert.match(COMMANDS["notifications create"].help, /Reuse --idempotency-key/);
  assert.match(COMMANDS["notifications update"].help, /Confirm every new address with the person first/);
  assert.match(COMMANDS["emails digest"].help, /everyone on the list sees this website’s numbers/);
  assert.match(COMMANDS["emails errors"].help, /--to works as for the Digest/);
  assert.doesNotMatch(COMMANDS["notifications delete"].help, /Confirm/);
  assert.match(COMMANDS["notifications create"].help, /If the person doesn’t say what to watch, use --flow site/);
  for (const name of ["notifications create", "notifications update"]) {
    assert.ok(COMMANDS[name].usage.includes("--flow <flow_id|site|any>"));
    assert.match(COMMANDS[name].help, /This whole site/);
    assert.match(COMMANDS[name].help, /Any individual flow/);
  }
  assert.match(COMMANDS["notifications create"].help, /--flow is required/);
  assert.match(COMMANDS["notifications update"].help, /Without --flow the choice stays the same/);
});
