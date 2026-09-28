const test = require('node:test');
const assert = require('node:assert/strict');
const { analysisId, bodyHash, readConfig, releaseBlock, validateAnalysis } = require('./model');
const { sampleAnalysis } = require('./sample');
const { sourceEvidence, peek } = require('./tools');
const config = readConfig({ DLQ_MODE: 'mock' });

test('sample validates and identity uses lossless sequence numbers', () => {
  const record = sampleAnalysis(config);
  assert.deepEqual(validateAnalysis(record, config), record);
  record.source.sequenceNumber = '9223372036854775807';
  record.id = analysisId(config.queueId, record.source.sequenceNumber);
  assert.doesNotThrow(() => validateAnalysis(record, config));
  record.source.sequenceNumber = '9223372036854775808';
  record.id = analysisId(config.queueId, record.source.sequenceNumber);
  assert.throws(() => validateAnalysis(record, config));
});

for (const [label, mutate] of [
  ['foreign destination', r => { r.source.queue = 'another-queue'; }],
  ['forged identity', r => { r.id = '0'.repeat(64); }],
  ['numeric sequence', r => { r.source.sequenceNumber = 1; }],
  ['no approval', r => { r.requiresHumanApproval = false; }],
  ['payload storage', r => { r.body = 'sensitive'; }],
  ['approval injection', r => { r.status = 'released'; }],
  ['unsupported version', r => { r.schemaVersion = '2.0'; }],
  ['unbounded validity', r => { r.expiresAtUtc = new Date(Date.now() + 172800000).toISOString(); }],
  ['invalid timestamp', r => { r.analysedAtUtc = 'yesterday'; }],
  ['invalid confidence', r => { r.confidence = 1.1; }]
]) {
  test(`rejects ${label}`, () => {
    const record = sampleAnalysis(config);
    mutate(record);
    assert.throws(() => validateAnalysis(record, config), { status: 422 });
  });
}

test('strips only Cosmos system properties', () => {
  const record = sampleAnalysis(config);
  assert.deepEqual(validateAnalysis({ ...record, _etag: 'tag', _ts: 123 }, config), record);
});

test('null, array and primitive analysis input has an explicit validation error', () => {
  for (const value of [null, [], true, 'invalid']) {
    assert.throws(() => validateAnalysis(value, config), { status: 422 });
  }
});

test('expired, future, non-retry and previously attempted analyses cannot be released', () => {
  const record = sampleAnalysis(config, 100000);
  assert.equal(releaseBlock(record, null, 100000), null);
  assert.match(releaseBlock(record, null, 0), /future/);
  assert.match(releaseBlock(record, null, 4000000), /expired/);
  assert.match(releaseBlock(record, { status: 'sent' }, 100000), /already/);
  for (const recommendedAction of ['review', 'do_not_retry']) {
    assert.match(releaseBlock({ ...record, recommendedAction }, null, 100000), /investigation/);
  }
});

test('raw body hash matches exact bytes and rejects structured AMQP values', () => {
  assert.equal(bodyHash(Buffer.from('hello')), bodyHash('hello'));
  assert.notEqual(bodyHash('{"a":1}'), bodyHash('{ "a":1 }'));
  assert.throws(() => bodyHash({ a: 1 }), { status: 409 });
});

test('Azure never falls back to mock, and mock is forbidden in Container Apps', () => {
  assert.throws(() => readConfig({}), /namespace/);
  assert.throws(() => readConfig({ DLQ_MODE: 'moc' }), /azure or mock/);
  assert.throws(() => readConfig({ DLQ_MODE: 'mock', CONTAINER_APP_NAME: 'deployed' }), /local-only/);
  const azure = readConfig({
    SERVICEBUS_NAMESPACE: 'test.servicebus.windows.net', SERVICEBUS_QUEUE: 'orders',
    COSMOS_ENDPOINT: 'https://example.documents.azure.com', COSMOS_DATABASE: 'review'
  });
  assert.equal(azure.mode, 'azure');
  assert.equal(azure.releaseEnabled, false);
  assert.equal(azure.platformAuth, false);
  assert.equal(azure.demoReadOnly, false);
});

test('anonymous read-only mode is explicit, Azure-only and overrides release opt-in', () => {
  const env = {
    SERVICEBUS_NAMESPACE: 'test.servicebus.windows.net', SERVICEBUS_QUEUE: 'orders',
    COSMOS_ENDPOINT: 'https://example.documents.azure.com', COSMOS_DATABASE: 'review',
    DLQ_RELEASE_ENABLED: 'true'
  };
  assert.equal(readConfig(env).releaseEnabled, true);
  for (const flag of ['false', '', 'TRUE']) {
    assert.equal(readConfig({ ...env, DLQ_DEMO_READ_ONLY: flag }).demoReadOnly, false);
  }
  const demo = readConfig({ ...env, DLQ_DEMO_READ_ONLY: 'true' });
  assert.equal(demo.demoReadOnly, true);
  assert.equal(demo.releaseEnabled, false);
  const mock = readConfig({ DLQ_MODE: 'mock', DLQ_DEMO_READ_ONLY: 'true' });
  assert.equal(mock.demoReadOnly, false);
  assert.equal(mock.releaseEnabled, true);
});

test('peek is bounded, non-settling and does not emit message bodies', async () => {
  let closed = false;
  const message = {
    sequenceNumber: 9007199254740993n, messageId: 'id', body: Buffer.from('private body'),
    _rawAmqpMessage: { bodyType: 'data' },
    enqueuedTimeUtc: new Date(), deadLetterReason: 'MaxDeliveryCountExceeded'
  };
  const bus = { createReceiver(queue, options) {
    assert.equal(queue, config.queue);
    assert.equal(options.subQueueType, 'deadLetter');
    assert.equal(options.skipParsingBodyAsJson, true);
    return {
      async peekMessages(count) { assert.equal(count, 50); return [message]; },
      async close() { closed = true; }
    };
  } };
  const result = await peek(bus, config);
  assert.equal(result.messages[0].source.sequenceNumber, '9007199254740993');
  assert.equal(JSON.stringify(result).includes('private body'), false);
  assert.equal(closed, true);
  assert.equal(sourceEvidence(message, config).id, analysisId(config.queueId, '9007199254740993'));
});
