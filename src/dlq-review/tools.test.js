const test = require('node:test');
const assert = require('node:assert/strict');
const { readConfig, validateAnalysis } = require('./model');
const { main, seed } = require('./tools');
const config = readConfig({ DLQ_MODE: 'mock' });

test('seed requires explicit opt-in before creating Azure clients', async () => {
  await assert.rejects(main(['seed']), /explicit --confirm-demo-seed/);
  await assert.rejects(main(['seed', '--yes']), /explicit --confirm-demo-seed/);
});

test('seed refuses a populated queue without sending, receiving or publishing', async () => {
  let writes = 0;
  const bus = {
    createReceiver() { return { async peekMessages() { return [{}]; }, async close() {} }; },
    createSender() { return { async sendMessages() { writes++; }, async close() {} }; }
  };
  await assert.rejects(seed(bus, { async publish() { writes++; } }, config), /empty/);
  assert.equal(writes, 0);
});

test('seed publishes only an observed, matching synthetic DLQ message', async () => {
  let message;
  let deadLettered = false;
  let published;
  const events = [];
  const bus = {
    createSender() {
      return {
        async sendMessages(value) {
          events.push('send');
          message = {
            ...value, sequenceNumber: 123n, enqueuedTimeUtc: new Date(),
            _rawAmqpMessage: { bodyType: 'data' }
          };
        },
        async close() {}
      };
    },
    createReceiver(queue, options) {
      assert.equal(queue, config.queue);
      const dlq = options.subQueueType === 'deadLetter';
      return {
        async peekMessages() { return dlq && deadLettered ? [message] : []; },
        async receiveMessages() { events.push('receive'); return [message]; },
        async deadLetterMessage(target, properties) {
          assert.equal(target.messageId, message.messageId);
          events.push('deadletter');
          Object.assign(message, properties);
          deadLettered = true;
        },
        async close() {}
      };
    }
  };
  const result = await seed(bus, {
    async publish(value) { events.push('publish'); published = validateAnalysis(value, config); }
  }, config);
  assert.deepEqual(events, ['send', 'receive', 'deadletter', 'publish']);
  assert.equal(result.analysisId, published.id);
  assert.equal(published.source.sequenceNumber, '123');
  assert.equal(published.source.messageId, message.messageId);
  assert.match(published.summary, /Synthetic/);
});
