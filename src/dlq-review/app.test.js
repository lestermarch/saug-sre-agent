const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createApp } = require('./app');
const { createAuthorizer, createCsrf } = require('./auth');
const { createMockStore } = require('./store');
const { readConfig } = require('./model');
const { sampleAnalysis } = require('./sample');
const { createReleaseService } = require('./release');
const logger = { error() {} };

async function fixture(t, options = {}) {
  const config = { ...readConfig({ DLQ_MODE: 'mock' }), ...options.config };
  const record = sampleAnalysis(config);
  if (options.mutate) options.mutate(record);
  const store = createMockStore(config, [record]);
  let sends = 0;
  const release = createReleaseService({
    config, store, logger,
    gateway: { async acquire() {
      return { async send() { sends++; }, async complete() {}, async close() {} };
    } }
  });
  if (options.store) Object.assign(store, options.store);
  const app = createApp({ config, store, release, logger });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin, record, store, sends: () => sends,
    get: (url = '/') => fetch(`${origin}${url}`),
    async post(fields, headers = {}) {
      return fetch(`${origin}/messages/${record.id}/release`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin, ...headers },
        body: new URLSearchParams(fields)
      });
    }
  };
}

test('GOV.UK page renders explicit mock status, finding, confirmation form and assets', async t => {
  const f = await fixture(t);
  const index = await f.get();
  assert.equal(index.status, 200);
  assert.match(await index.text(), /Local simulation/);
  const detail = await f.get(`/messages/${f.record.id}`);
  assert.equal(detail.status, 200);
  const html = await detail.text();
  assert.match(html, /Agent findings/);
  assert.match(html, /Simulate release/);
  assert.match(html, /name="confirm"/);
  assert.match(html, /govuk-skip-link/);
  assert.match(detail.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(detail.headers.get('referrer-policy'), 'same-origin');
  for (const asset of ['/stylesheets/govuk-frontend.min.css', '/javascripts/govuk-frontend.min.js', '/javascripts/app.js']) {
    assert.equal((await f.get(asset)).status, 200);
  }
});

test('human confirmation is required, successful POST redirects to persistent audit and replay is blocked', async t => {
  const f = await fixture(t);
  const html = await (await f.get(`/messages/${f.record.id}`)).text();
  const csrf = html.match(/name="csrf" value="([^"]+)"/)[1];
  const invalid = await f.post({ csrf, reason: 'Service recovered and duplicate handling confirmed.' });
  assert.equal(invalid.status, 400);
  const errorHtml = await invalid.text();
  assert.match(errorHtml, /Error: Review message/);
  assert.match(errorHtml, /href="#confirm"/);
  assert.equal(errorHtml.includes('id="reason-error"'), false);
  assert.equal(f.sends(), 0);
  const result = await f.post({ csrf, confirm: 'yes', reason: 'Service recovered and duplicate handling confirmed.' });
  assert.equal(result.status, 303);
  const audit = await (await f.get(result.headers.get('location'))).text();
  assert.match(audit, /Simulated release completed/);
  assert.match(audit, /local-demo-operator/);
  assert.equal((await f.post({ csrf, confirm: 'yes', reason: 'Service recovered again.' })).status, 409);
  assert.equal(f.sends(), 1);
});

test('invalid CSRF and cross-origin posts fail before sending', async t => {
  const f = await fixture(t);
  const html = await (await f.get(`/messages/${f.record.id}`)).text();
  const csrf = html.match(/name="csrf" value="([^"]+)"/)[1];
  assert.equal((await f.post({ csrf: 'bad', confirm: 'yes', reason: 'Approved reason' })).status, 403);
  assert.equal((await f.post({ csrf, confirm: 'yes', reason: 'Approved reason' }, { origin: 'https://evil.invalid' })).status, 403);
  assert.equal(f.sends(), 0);
});

test('analysis content is escaped rather than treated as HTML', async t => {
  const f = await fixture(t, { mutate: r => { r.summary = '<script>alert("injection")</script>'; } });
  const html = await (await f.get(`/messages/${f.record.id}`)).text();
  assert.match(html, /&lt;script&gt;/);
  assert.equal(html.includes('<script>alert('), false);
});

test('unavailable Cosmos is an explicit 503, not an empty successful page', async t => {
  const f = await fixture(t, { store: {
    async list() { throw new Error('Cosmos failure'); },
    async ready() { throw new Error('Cosmos failure'); }
  } });
  assert.equal((await f.get()).status, 503);
  assert.equal((await f.get('/health/ready')).status, 503);
  assert.equal((await f.get('/health/live')).status, 200);
});

test('live mode denies access without operator authentication configuration', async t => {
  const f = await fixture(t, { config: { mode: 'azure' } });
  const response = await f.get();
  assert.equal(response.status, 503);
  assert.match(await response.text(), /sign-in is not configured/);
});

test('public demo reads Azure-mode analyses without sign-in and never exposes a release form', async t => {
  const f = await fixture(t, { config: { mode: 'azure', demoReadOnly: true, releaseEnabled: true } });
  const index = await f.get();
  assert.equal(index.status, 200);
  const indexHtml = await index.text();
  assert.match(indexHtml, /Public demo/);
  assert.match(indexHtml, /Use synthetic data only/);
  assert.match(indexHtml, /Messages needing review/);
  const detail = await f.get(`/messages/${f.record.id}`);
  assert.equal(detail.status, 200);
  const html = await detail.text();
  assert.match(html, /Agent findings/);
  assert.match(html, /public demo is read-only/);
  assert.doesNotMatch(html, /<form|name="csrf"|Approve and release|Simulate release/);
  const post = await f.post({ csrf: 'forged', confirm: 'yes', reason: 'Attempted anonymous release' });
  assert.equal(post.status, 403);
  const error = await post.text();
  assert.match(error, /Messages cannot be released/);
  assert.doesNotMatch(error, /Sign in with Microsoft Entra ID/);
  assert.equal(f.sends(), 0);
  assert.equal((await f.store.get(f.record.id)).release, null);
  assert.equal((await fetch(`${f.origin}/`, { method: 'HEAD' })).status, 200);
});

test('public demo withholds operator identity and reason from prior audit details', async t => {
  const f = await fixture(t, { config: { mode: 'azure', demoReadOnly: true } });
  await f.store.claimRelease({
    id: f.record.id, queueId: f.record.queueId, actor: 'private-operator-id',
    reason: 'Private audit explanation', status: 'claimed'
  });
  const html = await (await f.get(`/messages/${f.record.id}`)).text();
  assert.match(html, /Release audit/);
  assert.doesNotMatch(html, /private-operator-id|Private audit explanation|Operator object ID/);
});

test('public demo authorisation ignores identity headers and rejects every non-read method', async () => {
  const authorize = createAuthorizer({ mode: 'azure', demoReadOnly: true });
  const request = method => ({ method, get() { throw new Error('Must not trust identity headers'); } });
  assert.equal(await authorize(request('GET')), null);
  assert.equal(await authorize(request('HEAD')), null);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    await assert.rejects(authorize(request(method)), { status: 403 });
  }
});

test('missing and invalid document IDs return 404', async t => {
  const f = await fixture(t);
  assert.equal((await f.get('/messages/not-an-id')).status, 404);
  assert.equal((await f.get(`/messages/${'a'.repeat(64)}`)).status, 404);
});

test('expired and investigate recommendations show no release button', async t => {
  const f = await fixture(t, { mutate: r => { r.recommendedAction = 'do_not_retry'; } });
  const html = await (await f.get(`/messages/${f.record.id}`)).text();
  assert.match(html, /needs investigation/);
  assert.equal(html.includes('action="/messages/'), false);
});

test('CSRF tokens are actor-bound, message-bound and expire', () => {
  let time = 0;
  const csrf = createCsrf(Buffer.alloc(32, 1), () => time);
  const token = csrf.issue('actor', 'message');
  assert.equal(csrf.verify(token, 'actor', 'message'), true);
  assert.equal(csrf.verify(token, 'other', 'message'), false);
  assert.equal(csrf.verify(token, 'actor', 'other'), false);
  time = 600001;
  assert.equal(csrf.verify(token, 'actor', 'message'), false);
});

test('Easy Auth authorisation checks provider, tenant, human object ID and platform boundary', async () => {
  const config = {
    mode: 'azure', platformAuth: true, clientId: 'client', tenantId: 'tenant', operatorIds: ['operator']
  };
  const principal = {
    auth_typ: 'aad', claims: [
      { typ: 'oid', val: 'operator' }, { typ: 'tid', val: 'tenant' }
    ]
  };
  const request = object => ({ get: () => Buffer.from(JSON.stringify(object)).toString('base64') });
  const authorize = createAuthorizer(config);
  assert.equal(await authorize(request(principal)), 'operator');
  await assert.rejects(authorize({ get: () => undefined }), { status: 401 });
  await assert.rejects(authorize(request({ ...principal, auth_typ: 'github' })), { status: 401 });
  await assert.rejects(authorize(request({ ...principal, claims: [...principal.claims, { typ: 'idtyp', val: 'app' }] })), { status: 403 });
  await assert.rejects(authorize(request({ ...principal, claims: [{ typ: 'oid', val: 'other' }, { typ: 'tid', val: 'tenant' }] })), { status: 403 });
  await assert.rejects(authorize(request({ ...principal, claims: [{ typ: 'oid', val: 'operator' }, { typ: 'tid', val: 'foreign' }] })), { status: 403 });
  await assert.rejects(createAuthorizer({ ...config, platformAuth: false })(request(principal)), { status: 503 });
});
