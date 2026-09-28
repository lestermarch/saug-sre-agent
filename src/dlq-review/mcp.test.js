const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes, randomUUID } = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createMcpApp, readMcpConfig, PUBLIC_DEMO_POLICY, OBSERVATION_TTL } = require('./mcp');
const { readConfig } = require('./model');
const { planBatch } = require('./demo');
const schema = require('./analysis.schema.json');
const config = readConfig({ DLQ_MODE: 'mock' });

async function fixture(t, overrides = {}) {
  const key = randomBytes(32).toString('base64url');
  const writes = [];
  const calls = [];
  let clock = Date.now();
  const message = {
    sequenceNumber: 9007199254740993n, messageId: `demo-${randomUUID()}`,
    body: Buffer.from('synthetic'), _rawAmqpMessage: { bodyType: 'data' },
    enqueuedTimeUtc: new Date(clock - 60000), deadLetterReason: 'DemoDependencyUnavailable'
  };
  const bus = {
    createReceiver(queue, options) {
      calls.push({ queue, options });
      return {
        async peekMessages(count, request) {
          assert.equal(count, 50);
          assert.ok(request.abortSignal instanceof AbortSignal);
          return overrides.messages || [message];
        },
        async close() { calls.push('close'); }
      };
    }
  };
  const analyses = {
    async read() { if (overrides.readError) throw overrides.readError; },
    items: { async create(value) {
      if (overrides.create) return overrides.create(value);
      writes.push(value);
      return { resource: value };
    } }
  };
  const mcp = createMcpApp({
    config, apiKey: key, bus, analyses, now: () => clock,
    logger: { info() {} }, ...overrides.app
  });
  const http = mcp.app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const url = `http://127.0.0.1:${http.address().port}`;
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(async ({ client }) => {
      await client.close();
    }));
    await mcp.close();
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
  });
  async function connect() {
    const client = new Client({ name: 'mcp-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } }
    });
    await client.connect(transport);
    clients.push({ client, transport });
    return client;
  }
  const client = await connect();
  async function observe() {
    const reply = await client.callTool({ name: 'PeekDlqEvidence', arguments: {} });
    assert.ok(!reply.isError, JSON.stringify(reply));
    return JSON.parse(reply.content[0].text);
  }
  function analysis(observation) {
    const policy = observation.publicationPolicy;
    return {
      schemaVersion: '1.0', ...observation.messages[0],
      analysedAtUtc: new Date(clock).toISOString(), expiresAtUtc: new Date(clock + 3600000).toISOString(),
      summary: policy.summary, category: policy.category, confidence: 0.25,
      evidence: policy.evidence, recommendedAction: policy.recommendedAction,
      prerequisites: policy.prerequisites, requiresHumanApproval: true,
      agent: { name: policy.agentName, runId: randomUUID() }
    };
  }
  return {
    client, connect, observe, analysis, writes, calls, url, key,
    advance(ms) { clock += ms; },
    publish(value, c = client) { return c.callTool({ name: 'PublishDlqAnalysis', arguments: value }); }
  };
}

test('MCP fails closed without a strong credential and deployed hostname', () => {
  assert.throws(() => readMcpConfig({}), /credential/);
  assert.throws(() => readMcpConfig({ DLQ_MCP_API_KEY: 'short' }), /credential/);
  assert.throws(() => readMcpConfig({ DLQ_MCP_API_KEY: 'VALIDATION-ONLY-NOT-A-DEPLOYMENT-CREDENTIAL-000000' }), /credential/);
  assert.throws(() => readMcpConfig({ DLQ_MCP_API_KEY: 'a'.repeat(43), CONTAINER_APP_NAME: 'mcp' }), /hostname/);
});

test('operator demo batches can be observed and published through the real MCP protocol', async t => {
  const messages = planBatch(randomUUID(), 5).map((message, index) => ({
    ...message, sequenceNumber: 9007199254740993n + BigInt(index),
    _rawAmqpMessage: { bodyType: 'data' }, enqueuedTimeUtc: new Date(),
    deadLetterReason: 'DemoDependencyUnavailable'
  }));
  const f = await fixture(t, { messages });
  const observation = await f.observe();
  assert.equal(observation.messages.length, 5);
  assert.equal(f.writes.length, 0, 'Peeking must not pre-populate analyses');
  const runId = randomUUID();
  for (const message of observation.messages) {
    const analysis = f.analysis({ ...observation, messages: [message] });
    analysis.agent.runId = runId;
    const result = await f.publish(analysis);
    assert.ok(!result.isError, JSON.stringify(result));
  }
  assert.equal(f.writes.length, 5);
  assert.deepEqual(f.writes.map(item => item.source.messageId), messages.map(item => item.messageId));
  assert.ok(f.writes.every(item => item.recommendedAction === 'review'));
});

test('real MCP client discovers exactly the two restricted tools and authoritative schema', async t => {
  const f = await fixture(t);
  const { tools } = await f.client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ['PeekDlqEvidence', 'PublishDlqAnalysis']);
  assert.deepEqual(tools[1].inputSchema, schema);
  assert.equal(tools[1].annotations.readOnlyHint, false);
  const result = await f.client.callTool({ name: 'seed', arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(f.calls.length, 0);
});

test('anonymous/wrong-token MCP and dependency requests fail before parsing or Azure calls', async t => {
  const f = await fixture(t);
  for (const path of ['/mcp', '/health/dependencies']) {
    for (const authorization of ['', 'Bearer invalid']) {
      const reply = await fetch(`${f.url}${path}`, { headers: { authorization } });
      assert.equal(reply.status, 401);
    }
  }
  assert.equal((await fetch(`${f.url}/health/ready`)).status, 200);
  assert.equal(f.calls.length, 0);
  assert.equal(f.writes.length, 0);
});

test('MCP rejects browser origins, oversized bodies and destination overrides', async t => {
  const f = await fixture(t);
  const headers = { Authorization: `Bearer ${f.key}`, 'Content-Type': 'application/json' };
  assert.equal((await fetch(`${f.url}/mcp`, { headers: { ...headers, Origin: 'https://evil.invalid' } })).status, 403);
  assert.equal((await fetch(`${f.url}/mcp`, { method: 'POST', headers, body: '{"x":"' + 'x'.repeat(80000) + '"}' })).status, 413);
  const reply = await f.client.callTool({ name: 'PeekDlqEvidence', arguments: { queue: 'other' } });
  assert.equal(reply.isError, true);
  assert.equal(f.calls.length, 0);
});

test('peek preserves 64-bit evidence, excludes bodies and never invokes receive/settle/send', async t => {
  const f = await fixture(t);
  const observation = await f.observe();
  assert.equal(observation.messages[0].source.sequenceNumber, '9007199254740993');
  assert.equal(observation.messages[0].body, undefined);
  assert.equal(f.calls[0].options.subQueueType, 'deadLetter');
  assert.equal(f.calls[0].options.skipParsingBodyAsJson, true);
  assert.equal(f.calls[1], 'close');
  assert.deepEqual(observation.publicationPolicy, PUBLIC_DEMO_POLICY);
  const again = await f.client.callTool({ name: 'PeekDlqEvidence', arguments: {} });
  assert.equal(again.isError, true);
  assert.equal(f.calls.length, 2);
});

test('public demo excludes non-synthetic identities and non-allowlisted reasons', async t => {
  const base = {
    sequenceNumber: 1n, body: Buffer.from('private'), _rawAmqpMessage: { bodyType: 'data' },
    enqueuedTimeUtc: new Date(), deadLetterReason: 'DemoDependencyUnavailable'
  };
  const f = await fixture(t, { messages: [
    { ...base, messageId: 'customer@example.invalid' },
    { ...base, sequenceNumber: 2n, messageId: `demo-${randomUUID()}`, deadLetterReason: 'private detail' }
  ] });
  const observed = await f.observe();
  assert.deepEqual(observed.messages, []);
  assert.equal(observed.excludedCount, 2);
  assert.ok(!JSON.stringify(observed).includes('customer@'));
  assert.ok(!JSON.stringify(observed).includes('private detail'));
});

test('publication is create-only and acknowledgement follows the actual Cosmos write', async t => {
  const f = await fixture(t);
  const record = f.analysis(await f.observe());
  const reply = await f.publish(record);
  assert.ok(!reply.isError);
  assert.deepEqual(f.writes, [record]);
  assert.equal(reply.structuredContent.analysisId, record.id);
  const duplicate = await f.publish(record);
  assert.equal(duplicate.isError, true);
  assert.equal(f.writes.length, 1);
});

test('foreign sessions cannot use another session evidence', async t => {
  const f = await fixture(t);
  const record = f.analysis(await f.observe());
  assert.equal((await f.publish(record, await f.connect())).isError, true);
  assert.equal(f.writes.length, 0);
});

test('expired observations and altered exact source are rejected before writing', async t => {
  const f = await fixture(t);
  const record = f.analysis(await f.observe());
  assert.equal((await f.publish({ ...record, source: { ...record.source, bodySha256: '0'.repeat(64) } })).isError, true);
  f.advance(OBSERVATION_TTL);
  assert.equal((await f.publish(record)).isError, true);
  assert.equal(f.writes.length, 0);
});

test('publication rejects extra metadata, schema violations, unsafe prose and retry recommendations', async t => {
  const f = await fixture(t);
  const record = f.analysis(await f.observe());
  const invalid = [
    { ...record, _etag: 'stripped-by-other-paths' },
    { ...record, confidence: 0.9 },
    { ...record, requiresHumanApproval: false },
    { ...record, summary: 'customer@example.invalid' },
    { ...record, summary: 'x'.repeat(66000) },
    { ...record, recommendedAction: 'retry' },
    { ...record, agent: { ...record.agent, runId: 'free-form-secret' } },
    { ...record, expiresAtUtc: new Date(Date.now() + 7200000).toISOString() },
    { ...record, analysedAtUtc: new Date(Date.now() + 120000).toISOString() }
  ];
  for (const candidate of invalid) assert.equal((await f.publish(candidate)).isError, true);
  assert.equal(f.writes.length, 0);
});

test('Cosmos conflict/dependency failure never becomes success and blocks same-observation retry', async t => {
  for (const code of [409, 403, 503]) {
    let attempts = 0;
    const f = await fixture(t, { create() { attempts++; throw Object.assign(new Error('sensitive SDK detail'), { code }); } });
    const record = f.analysis(await f.observe());
    const reply = await f.publish(record);
    assert.equal(reply.isError, true);
    assert.ok(!JSON.stringify(reply).includes('sensitive'));
    assert.equal((await f.publish(record)).isError, true);
    assert.equal(attempts, 1);
  }
});

test('parallel publications cannot race within a session', async t => {
  let unblock;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const waiting = new Promise(resolve => { unblock = resolve; });
  const f = await fixture(t, { async create() { entered(); await waiting; } });
  const record = f.analysis(await f.observe());
  const first = f.publish(record);
  await started;
  const second = await f.publish(record);
  assert.equal(second.isError, true);
  unblock();
  assert.ok(!(await first).isError);
});

test('authenticated dependency probe verifies Cosmos without querying or writing items', async t => {
  const f = await fixture(t);
  const reply = await fetch(`${f.url}/health/dependencies`, { headers: { Authorization: `Bearer ${f.key}` } });
  assert.equal(reply.status, 200);
  assert.equal((await reply.json()).cosmosMetadata, 'accessible');
  assert.equal(f.writes.length, 0);
  assert.equal(f.calls.length, 0);
});

test('session capacity is exactly twenty and expired sessions are reclaimed', async t => {
  const f = await fixture(t);
  for (let i = 1; i < 20; i++) await f.connect();
  const request = {
    method: 'POST',
    headers: { Authorization: `Bearer ${f.key}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'quota', version: '1' } } })
  };
  assert.equal((await fetch(`${f.url}/mcp`, request)).status, 429);
  f.advance(15 * 60000);
  assert.equal((await fetch(`${f.url}/mcp`, request)).status, 200);
});

test('authenticated request rate is exactly 120 per minute and then resets', async t => {
  const f = await fixture(t);
  await f.client.listTools();
  f.advance(60000);
  const headers = { Authorization: `Bearer ${f.key}` };
  for (let i = 0; i < 120; i++) assert.equal((await fetch(`${f.url}/missing`, { headers })).status, 404);
  assert.equal((await fetch(`${f.url}/missing`, { headers })).status, 429);
  f.advance(60000);
  assert.equal((await fetch(`${f.url}/missing`, { headers })).status, 404);
});

test('dependency failure is explicit without leaking SDK details', async t => {
  const f = await fixture(t, { readError: new Error('private endpoint secret detail') });
  const reply = await fetch(`${f.url}/health/dependencies`, { headers: { Authorization: `Bearer ${f.key}` } });
  assert.equal(reply.status, 503);
  assert.ok(!(await reply.text()).includes('secret detail'));
});
