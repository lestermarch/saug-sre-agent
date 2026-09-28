const test = require('node:test');
const assert = require('node:assert/strict');
const { readConfig } = require('./model');
const { sampleAnalysis } = require('./sample');
const { createMockStore } = require('./store');
const { createReleaseService, createBusGateway, replayMessage } = require('./release');
const config = readConfig({ DLQ_MODE: 'mock' });
const logger = { error() {} };

function fixture(options = {}) {
  const record = sampleAnalysis(config);
  const store = createMockStore(config, [record]);
  const calls = [];
  const gateway = {
    async acquire() {
      calls.push('acquire');
      if (options.fail === 'acquire') throw new Error('missing');
      return {
        async send(id) { calls.push(['send', id]); if (options.fail === 'send') throw new Error('uncertain'); },
        async complete() { calls.push('complete'); if (options.fail === 'complete') throw new Error('lock lost'); },
        async close() { calls.push('close'); }
      };
    }
  };
  if (options.auditFail) {
    const save = store.saveRelease;
    store.saveRelease = async (audit, changes) => {
      if (changes.status === options.auditFail) throw new Error('Cosmos unavailable');
      return save(audit, changes);
    };
  }
  const release = createReleaseService({ store, gateway, config: { ...config, ...options.config }, logger });
  return { record, store, calls, release };
}

test('approved release claims before send, sends before complete and persists actor and reason', async () => {
  const f = fixture();
  const result = await f.release(f.record.id, 'operator', 'Consumer recovered and order is unprocessed.');
  assert.equal(result.status, 'released');
  assert.equal(result.actor, 'operator');
  assert.match(result.reason, /Consumer recovered/);
  assert.deepEqual(f.calls, ['acquire', ['send', `dlq-${f.record.id}`], 'complete', 'close']);
  assert.equal((await f.store.get(f.record.id)).release.status, 'released');
});

test('concurrent clicks claim once and never send twice', async () => {
  const f = fixture();
  const results = await Promise.allSettled([
    f.release(f.record.id, 'one', 'Approved reason one'),
    f.release(f.record.id, 'two', 'Approved reason two')
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  assert.equal(f.calls.filter(c => Array.isArray(c)).length, 1);
});

for (const fail of ['acquire', 'send', 'complete']) {
  test(`${fail} failure is durable, blocks retry and never removes an unsent message`, async () => {
    const f = fixture({ fail });
    await assert.rejects(f.release(f.record.id, 'operator', 'Approved reason'), { status: 503 });
    assert.equal((await f.store.get(f.record.id)).release.status, 'needs_reconciliation');
    if (fail !== 'complete') assert.equal(f.calls.includes('complete'), false);
    const previousCalls = f.calls.length;
    await assert.rejects(f.release(f.record.id, 'operator', 'Retry reason'), { status: 409 });
    assert.equal(f.calls.length, previousCalls);
  });
}

for (const auditFail of ['sending', 'sent', 'released', 'needs_reconciliation']) {
  test(`Cosmos failure writing ${auditFail} never produces a confirmed success`, async () => {
    const f = fixture({ auditFail, ...(auditFail === 'needs_reconciliation' ? { fail: 'send' } : {}) });
    await assert.rejects(f.release(f.record.id, 'operator', 'Approved reason'), { status: 503 });
    if (['sending', 'sent'].includes(auditFail)) assert.equal(f.calls.includes('complete'), false);
    if (auditFail === 'sending') assert.equal(f.calls.some(c => Array.isArray(c)), false);
    assert.notEqual((await f.store.get(f.record.id)).release.status, 'released');
    await assert.rejects(f.release(f.record.id, 'operator', 'Retry reason'), { status: 409 });
  });
}

test('disabled release does not claim or contact Service Bus', async () => {
  const f = fixture({ config: { releaseEnabled: false } });
  await assert.rejects(f.release(f.record.id, 'operator', 'Approved reason'), { status: 403 });
  assert.equal((await f.store.get(f.record.id)).release, null);
  assert.deepEqual(f.calls, []);
});

test('public demo cannot claim or contact Service Bus even with releaseEnabled true', async () => {
  const f = fixture({ config: { demoReadOnly: true, releaseEnabled: true } });
  await assert.rejects(f.release(f.record.id, null, 'Attempted anonymous release'), { status: 403 });
  assert.equal((await f.store.get(f.record.id)).release, null);
  assert.deepEqual(f.calls, []);
});

test('stale or changed stored analysis is rejected before claiming', async () => {
  const f = fixture();
  const get = f.store.get;
  f.store.get = async id => {
    const result = await get(id);
    result.analysis.source.queue = 'other';
    return result;
  };
  await assert.rejects(f.release(f.record.id, 'operator', 'Approved reason'), { status: 422 });
  assert.deepEqual(f.calls, []);
});

function busFixture(change = {}, missing = false) {
  const record = sampleAnalysis(config);
  const target = {
    body: Buffer.from('{"orderId":"DEMO-001","biscuits":12}'),
    _rawAmqpMessage: { bodyType: 'data' },
    sequenceNumber: 1n, messageId: record.source.messageId,
    enqueuedTimeUtc: new Date(record.source.enqueuedTimeUtc), ...change
  };
  const abandoned = [];
  let closed = false;
  let received = 0;
  let renewed = false;
  const client = {
    createReceiver(queue, options) {
      assert.equal(queue, config.queue);
      assert.equal(options.subQueueType, 'deadLetter');
      assert.equal(options.receiveMode, 'peekLock');
      return {
        async receiveMessages(count) {
          received += count;
          if (!missing) return [{ ...target, sequenceNumber: 2n }, target];
          return Array.from({ length: count }, (_, i) => ({ ...target, sequenceNumber: BigInt(received + i + 2) }));
        },
        async abandonMessage(message) { abandoned.push(message.sequenceNumber.toString()); },
        async renewMessageLock() { renewed = true; },
        async completeMessage() {},
        async close() { closed = true; }
      };
    },
    createSender() { return { async sendMessages() {}, async close() {} }; }
  };
  return {
    gateway: createBusGateway(client, config, logger), source: record.source,
    state: () => ({ abandoned, closed, received, renewed })
  };
}

test('release locks only a verified target, abandons other scanned messages and renews target lock', async () => {
  const f = busFixture();
  const lease = await f.gateway.acquire(f.source);
  assert.deepEqual(f.state().abandoned, ['2']);
  assert.equal(f.state().renewed, true);
  await lease.close();
  assert.equal(f.state().closed, true);
});

for (const change of [
  { messageId: 'different' }, { body: Buffer.from('changed') },
  { enqueuedTimeUtc: new Date(0) }, { sessionId: 'unsupported' }
]) {
  test(`live message mismatch ${Object.keys(change)[0]} fails closed`, async () => {
    const f = busFixture(change);
    await assert.rejects(f.gateway.acquire(f.source), { status: 409 });
    assert.equal(f.state().closed, true);
  });
}

test('target search stops after 50 locked messages and abandons all non-targets', async () => {
  const f = busFixture({}, true);
  await assert.rejects(f.gateway.acquire(f.source), /first 50/);
  assert.equal(f.state().received, 50);
  assert.equal(f.state().abandoned.length, 50);
  assert.equal(f.state().closed, true);
});

test('replay preserves exact body and business properties but resets broker metadata', () => {
  const body = Buffer.from([0, 255, 17]);
  const copy = replayMessage({
    body, messageId: 'original', sequenceNumber: 23n,
    _rawAmqpMessage: { bodyType: 'data', properties: { contentEncoding: 'gzip' } },
    contentType: 'application/octet-stream', correlationId: 'correlation', subject: 'subject', replyToSessionId: 'reply-group',
    timeToLive: 1, deliveryCount: 10, scheduledEnqueueTimeUtc: new Date(),
    applicationProperties: { order: 12, DeadLetterReason: 'expired', DeadLetterErrorDescription: 'private' }
  }, 'replacement');
  assert.equal(copy.body, body);
  assert.equal(copy.bodyType, 'data');
  assert.equal(copy.properties.messageId, 'replacement');
  assert.equal(copy.properties.correlationId, 'correlation');
  assert.equal(copy.properties.subject, 'subject');
  assert.equal(copy.properties.contentEncoding, 'gzip');
  assert.equal(copy.properties.replyToGroupId, 'reply-group');
  assert.equal(copy.properties.replyToSessionId, undefined);
  assert.equal(copy.timeToLive, undefined);
  assert.equal(copy.scheduledEnqueueTimeUtc, undefined);
  assert.equal(copy.deliveryCount, undefined);
  assert.deepEqual(copy.applicationProperties, {
    order: 12, 'dlq-original-message-id': 'original', 'dlq-original-sequence-number': '23'
  });
});

test('AMQP string values keep their value encoding instead of being JSON-quoted as data', () => {
  const copy = replayMessage({
    body: 'plain value', _rawAmqpMessage: { bodyType: 'value' },
    messageId: 'original', sequenceNumber: 1n
  }, 'replacement');
  assert.equal(copy.body, 'plain value');
  assert.equal(copy.bodyType, 'value');
  assert.equal(copy.properties.messageId, 'replacement');
});

test('unsupported AMQP sequences are not replayed', () => {
  assert.throws(() => replayMessage({
    body: ['sequence'], _rawAmqpMessage: { bodyType: 'sequence' },
    messageId: 'original', sequenceNumber: 1n
  }, 'replacement'), { status: 409 });
});
