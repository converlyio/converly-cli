import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { formatResult, formatError, translateError } from '../src/output.js';

async function run(args, reply = () => [200, { ok: true }]) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url, method: req.method, body: text ? JSON.parse(text) : null });
      const [status, body] = reply(req);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const child = spawn(process.execPath, ['bin/converly.js', ...args, '--api', `http://127.0.0.1:${server.address().port}`], { env: { ...process.env, CONVERLY_API_KEY: 'sk_live_test', CONVERLY_OUTPUT: 'json' } });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    const code = await new Promise(resolve => child.on('close', resolve));
    return { code, out, err, seen };
  } finally { server.close(); }
}
const filters = { match: 'all', list: [{ field: 'test_field', op: 'only', values: [{ id: 'real-id', name: "Owner's form" }] }] };
test('create and update send public filters, with update keeping the stored tool', async () => {
  const created = await run(['flows', 'create', '--site', 'site_test', '--name', 'Test', '--trigger', 'test-tool', '--filters', JSON.stringify(filters)]);
  assert.equal(created.code, 0, created.err);
  assert.deepEqual(created.seen[0].body.trigger_config, { integrationId: 'test-tool', filters });
  const updated = await run(['flows', 'update', 'flow_test', '--filters', JSON.stringify(filters)]);
  assert.equal(updated.code, 0, updated.err);
  assert.deepEqual(updated.seen[0].body, { trigger_config: { filters } });
});
test('filter mistakes fail before any request', async () => {
  for (const extra of [['--filters', '{'], ['--filters', '{}', '--pages', '/contact'], ['--filters', '{}', '--json', '{}']]) {
    const result = await run(['flows', 'create', '--site', 'site_test', '--name', 'Test', '--trigger', 'test-tool', ...extra]);
    assert.equal(result.code, 1);
    assert.equal(result.seen.length, 0);
  }
});
test('one-tool discovery and options preserve server examples without field knowledge', async () => {
  const reply = { filter_fields: [{ field: 'a-future-field' }], example_filters: filters, next_step: "converly flows update <flow_id> --filters '<rules>'" };
  const result = await run(['triggers', 'future-tool'], () => [200, reply]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.seen[0].url, /integration_id=future-tool/);
  const shown = JSON.parse(result.out);
  assert.deepEqual(shown.example_filters, reply.example_filters);
  assert.ok(shown.next_step.startsWith(reply.next_step + ' --api http://127.0.0.1:'));
  const options = await run(['triggers', 'options', 'future-tool', '--site', 'site_test'], () => [200, reply]);
  const listed = JSON.parse(options.out);
  assert.deepEqual(listed.example_filters, reply.example_filters);
  assert.ok(listed.next_step.includes(reply.next_step + ' --api http://127.0.0.1:'));
  assert.match(listed.next_step, /Never invent values that are not in this list/);
  assert.match(listed.next_step, /Ask the user which listed value is theirs/);
  const source = readFileSync('src/commands/triggers.js', 'utf8');
  assert.doesNotMatch(source, /trigger_config\.conditions|fieldKey|field\s*===|field\s*:\s*["'](?:form|calendar|event_type|page)["']/);
});
test('all flow outputs strip old filter mirrors', () => {
  const flow = { id: 'flow_test', trigger_config: { integrationId: 'test-tool', filters, pages: ['/__converly_filters_v2__'], pageFilter: 'specific', conditions: {} } };
  const opts = { mode: 'json', origin: 'https://app.converly.io' };
  const get = JSON.parse(formatResult('flows get', flow, opts));
  assert.deepEqual(get.trigger_config, { integrationId: 'test-tool', filters });
  const list = JSON.parse(formatResult('flows list', { data: [flow], has_more: true }, opts));
  assert.deepEqual(list.data[0], get);
  assert.equal(list.has_more, true);
  for (const command of ['create', 'update', 'publish', 'unpublish', 'validate']) {
    assert.deepEqual(JSON.parse(formatResult(`flows ${command}`, flow, opts)), get);
    assert.deepEqual(JSON.parse(formatResult(`flows ${command}`, { flow }, opts)), { flow: get });
    assert.doesNotMatch(formatResult(`flows ${command}`, { flow }, { ...opts, mode: 'text' }), /__converly_filters_v2__|pageFilter|conditions/);
  }
  assert.equal(flow.trigger_config.pageFilter, 'specific');
});
test('both connect refusals carry the real site command from the server', async () => {
  const error = { code: 'site_setup_required', message: 'Set the website address first.', next_step: 'Set the website address with converly sites update site_actual --domain <website>.' };
  for (const command of ['triggers', 'destinations']) {
    const result = await run([command, 'connect', 'test-tool', '--site', 'site_actual'], req => req.url.includes('destination-types') ? [200, { data: [] }] : [409, { error }]);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.err).error.next_step, error.next_step);
  }
  assert.match(formatError({ error }, { mode: 'text' }), /converly sites update site_actual --domain <website>/);
});
test('docs read forwards the part and text search shows heading and passage', async () => {
  const result = await run(['docs', 'read', 'https://help.converly.io/a', '--part', '2']);
  assert.equal(result.code, 0, result.err);
  assert.match(result.seen[0].url, /part=2/);
  const invalid = await run(['docs', 'read', '/a', '--part', '0']);
  assert.equal(invalid.code, 1); assert.equal(invalid.seen.length, 0);
  const text = formatResult('docs search', { articles: [{ title: 'Title', url: 'https://help.converly.io/a', description: 'Description', heading: 'Matched heading', passage: 'Matched passage' }] }, { mode: 'text' });
  assert.match(text, /Matched heading/); assert.match(text, /Matched passage/);
});

test('new command suggestions retain staging in JSON and text', () => {
  const origin = 'https://converly-frontend-staging.up.railway.app';
  for (const mode of ['json', 'text']) {
    const output = formatResult('triggers', { filter_fields: [{ label: 'Form', meaning: 'Choose a form.', ops: ['only'], value_guidance: 'Get real values with `converly triggers options test-tool --site site_test`.' }], next_step: 'converly flows update flow_test --filters \'{}\'' }, { mode, origin });
    assert.match(output, /converly flows update flow_test --filters '\{\}' --staging/);
    assert.match(output, /converly triggers options test-tool --site site_test --staging/);
    const published = formatResult('flows publish', { next_step: 'Check with `converly events list --email <email>`.' }, { mode, origin });
    assert.match(published, /converly events list --email <email> --staging/);
  }
  const rulesCommand = `converly flows update flow_test --filters '${JSON.stringify(filters)}'`;
  const precise = JSON.parse(formatResult('triggers options', { next_step: rulesCommand }, { mode: 'json', origin }));
  assert.equal(precise.next_step, rulesCommand + ' --staging');
  const error = translateError({ next_step: 'Set the address with `converly sites update site_test --domain <website>`.' }, { origin });
  assert.match(error.next_step, /converly sites update site_test --domain <website> --staging/);
});

test('options only adds missing selection guidance when an example exists', async () => {
  for (const next_step of [
    'The command uses the first listed value as an example, so ask the user which one is theirs and use that.',
    'Ask the user which listed value is theirs and use that.',
  ]) {
    const result = await run(['triggers', 'options', 'future-tool', '--site', 'site_test'], () => [200, { example_filters: filters, next_step }]);
    const next = JSON.parse(result.out).next_step;
    assert.equal((next.match(/ask the user/gi) ?? []).length, 1);
    assert.match(next, /Never invent values that are not in this list/);
  }
  const reply = { next_step: 'No example command is available because this result has no filter values to use.' };
  const empty = await run(['triggers', 'options', 'future-tool', '--site', 'site_test'], () => [200, reply]);
  assert.deepEqual(JSON.parse(empty.out), reply);
});

test('one-tool text shows field keys and examples, or says there are no filters', () => {
  const result = formatResult('triggers', { filter_fields: [{ field: 'future_field', label: 'Future field', meaning: 'Choose which Future field counts.', example: filters }] }, { mode: 'text' });
  assert.match(result, /Future field \(future_field\)/);
  assert.ok(result.includes(JSON.stringify(filters, null, 2)));
  assert.equal(formatResult('triggers', { filter_fields: [] }, { mode: 'text' }), 'This tool has no filters.\n');
});
