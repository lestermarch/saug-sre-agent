const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { ItemResponse } = require('@azure/cosmos');
const { planBatch, createDemoOperations } = require('./demo');
const { main } = require('./demo-runner');
const { readConfig } = require('./model');
const { sourceEvidence } = require('./evidence');
const { sampleAnalysis } = require('./sample');
const config = readConfig({ DLQ_MODE: 'mock' });

function fixture(options = {}) {
  const active = [];
  const dead = [];
  const records = new Map();
  const audits = new Map();
  const events = [];
  const locked = new Set();
  let seq = 1n;
  function add(planned, target = active) {
    const message = {
      ...planned, sequenceNumber: seq++, enqueuedTimeUtc: new Date(),
      _rawAmqpMessage: { bodyType: 'data' },
      ...(target === dead ? { deadLetterReason: 'DemoDependencyUnavailable' } : {})
    };
    target.push(message);
    return message;
  }
  const bus = {
    createSender(queue) {
      assert.equal(queue, config.queue);
      return {
        async sendMessages(messages) {
          events.push('send');
          for (const message of messages.slice(0, options.partialSend || messages.length)) add(message);
          if (options.partialSend) throw new Error('uncertain send');
        },
        async close() {}
      };
    },
    createReceiver(queue, settings) {
      assert.equal(queue, config.queue);
      assert.equal(settings.receiveMode, 'peekLock');
      const target = settings.subQueueType ? dead : active;
      return {
        async peekMessages(count) { assert.equal(count, 51); return target.slice(0, count); },
        async receiveMessages(count) {
          events.push('receive');
          if (options.noReceive) return [];
          const messages = target.filter(m => !locked.has(m)).slice(0, count);
          messages.forEach(m => locked.add(m));
          return messages;
        },
        async deadLetterMessage(message, properties) {
          events.push('deadletter');
          assert.equal(properties.deadLetterReason, 'DemoDependencyUnavailable');
          target.splice(target.indexOf(message), 1);
          locked.delete(message);
          Object.assign(message, properties);
          dead.push(message);
        },
        async completeMessage(message) {
          events.push('complete');
          target.splice(target.indexOf(message), 1);
          locked.delete(message);
        },
        async abandonMessage(message) { events.push('abandon'); locked.delete(message); },
        async close() {}
      };
    }
  };
  const cosmos = {
    database(name) {
      assert.equal(name, config.cosmosDatabase);
      return { container(name) {
        const store = name === config.analysisContainer ? records : audits;
        return {
          items: {
            query(query, settings) {
              assert.match(query.query, /SELECT TOP 51/);
              assert.equal(settings.partitionKey, config.queueId);
              assert.equal(query.parameters[0].value, config.queueId);
              return { async fetchAll() {
                if (options.queryError) throw new Error('query failed');
                return { resources: [...records.values()].filter(r => query.parameters[1].value.includes(r.source.messageId)).slice(0, 51) };
              } };
            },
            async create() { throw new Error('Demo must never create Cosmos analyses'); }
          },
          item(id, partition) {
            assert.equal(partition, config.queueId);
            return {
              async read() {
                if (options.auditError) throw Object.assign(new Error('audit failed'), { code: options.auditError });
                if (options.auditResponse) return options.auditResponse;
                if (!store.has(id)) {
                  if (options.auditMissingThrows) throw Object.assign(new Error('not found'), { code: 404 });
                  return new ItemResponse(undefined, {}, 404);
                }
                return new ItemResponse(store.get(id), {}, 200);
              },
              async delete(request) {
                assert.equal(name, config.analysisContainer, 'Audits must never be deleted');
                events.push('delete');
                assert.deepEqual(request.accessCondition, { type: 'IfMatch', condition: store.get(id)._etag });
                if (options.deleteError) throw Object.assign(new Error('etag changed'), { code: 412 });
                store.delete(id);
              }
            };
          }
        };
      } };
    }
  };
  function analyse(message) {
    const record = { ...sampleAnalysis(config), ...sourceEvidence(message, config), _etag: randomUUID() };
    records.set(record.id, record);
    return record;
  }
  return {
    ops: createDemoOperations({ bus, cosmos, config }), active, dead, records, audits, events, add, analyse, options
  };
}

test('batch plans are deterministic, synthetic-only and limited to ten messages', () => {
  const id = randomUUID();
  assert.deepEqual(planBatch(id, 5), planBatch(id, 5));
  assert.equal(new Set(planBatch(id, 10).map(m => m.messageId)).size, 10);
  for (const message of planBatch(id, 10)) {
    assert.match(message.messageId, /^demo-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(JSON.parse(message.body).demo, true);
    assert.equal(message.applicationProperties.demoBatchId, id);
  }
  for (const count of [0, 11, 1.5, NaN, '5']) assert.throws(() => planBatch(id, count), /count/);
  assert.throws(() => planBatch('arbitrary', 5), /UUID/);
});

test('runner validates arguments and explicit mutation confirmation before Azure clients', async () => {
  await assert.rejects(main(['load', randomUUID(), '5']), /confirmation/);
  await assert.rejects(main(['reset', randomUUID(), '5', 'CONFIRM_DEMO_LOAD']), /confirmation/);
  await assert.rejects(main(['load', randomUUID(), '11', 'CONFIRM_DEMO_LOAD']), /arguments/);
  await assert.rejects(main(['load', randomUUID(), '5', 'CONFIRM_DEMO_LOAD']), /dedicated demo job/);
});

test('load puts the exact batch into the DLQ without creating analyses', async () => {
  const f = fixture();
  const id = randomUUID();
  const result = await f.ops.load(id, 5);
  assert.equal(result.deadLetter, 5);
  assert.equal(result.analysesCreated, 0);
  assert.equal(f.records.size, 0);
  assert.equal(f.active.length, 0);
  assert.equal(f.dead.length, 5);
  assert.equal(f.events.filter(e => e === 'send').length, 1);
  assert.equal(f.events.filter(e => e === 'deadletter').length, 5);
  assert.equal((await f.ops.status(id, 5)).deadLetter, 5);
});

test('load refuses existing messages and unavailable Cosmos before sending', async () => {
  const f = fixture();
  f.add(planBatch(randomUUID(), 1)[0]);
  await assert.rejects(f.ops.load(randomUUID(), 2), /empty/);
  assert.equal(f.events.length, 0);
  const broken = fixture({ queryError: true });
  await assert.rejects(broken.ops.load(randomUUID(), 2), /query failed/);
  assert.equal(broken.events.length, 0);
});

test('reset removes only batch messages and analyses, leaves unrelated data, and repeats safely', async () => {
  const f = fixture();
  const id = randomUUID();
  await f.ops.load(id, 3);
  for (const message of f.dead) f.analyse(message);
  const unrelated = f.add(planBatch(randomUUID(), 1)[0], f.dead);
  const otherRecord = f.analyse(unrelated);
  const result = await f.ops.reset(id, 3);
  assert.equal(result.deadLetterRemoved, 3);
  assert.equal(result.analysesRemoved, 3);
  assert.equal(result.releaseAuditsDeleted, 0);
  assert.deepEqual(f.dead, [unrelated]);
  assert.deepEqual([...f.records.keys()], [otherRecord.id]);
  const again = await f.ops.reset(id, 3);
  assert.equal(again.deadLetterRemoved, 0);
  assert.equal(again.analysesRemoved, 0);
});

test('ownership mismatch in a message or Cosmos record blocks all mutations', async () => {
  const f = fixture();
  const id = randomUUID();
  await f.ops.load(id, 1);
  f.dead[0].body = Buffer.from('not the original synthetic body');
  f.events.length = 0;
  await assert.rejects(f.ops.reset(id, 1), /ownership/);
  assert.equal(f.events.length, 0);
  const g = fixture();
  await g.ops.load(id, 1);
  const record = g.analyse(g.dead[0]);
  record.source.bodySha256 = '0'.repeat(64);
  g.events.length = 0;
  await assert.rejects(g.ops.reset(id, 1), /ownership/);
  assert.equal(g.events.length, 0);
});

test('release audits, including orphan audits, block reset without deleting anything', async () => {
  for (const withAnalysis of [true, false]) {
    const f = fixture();
    const id = randomUUID();
    await f.ops.load(id, 1);
    const record = f.analyse(f.dead[0]);
    f.audits.set(record.id, { id: record.id, status: 'needs_reconciliation' });
    if (!withAnalysis) f.records.clear();
    f.events.length = 0;
    await assert.rejects(f.ops.reset(id, 1), /audit exists/);
    assert.equal(f.events.length, 0);
    assert.equal(f.dead.length, 1);
    assert.equal(f.audits.size, 1);
  }
});

test('audit permission failures and locked messages never permit analysis deletion', async () => {
  for (const option of [401, 403, 429, 503].map(auditError => ({ auditError })).concat({ noReceive: true })) {
    const f = fixture();
    const id = randomUUID();
    await f.ops.load(id, 1);
    f.analyse(f.dead[0]);
    Object.assign(f.options, option);
    f.events.length = 0;
    await assert.rejects(f.ops.reset(id, 1));
    assert.equal(f.records.size, 1);
    assert.ok(!f.events.includes('complete'));
    assert.ok(!f.events.includes('delete'));
  }
});

test('reset accepts explicit SDK not-found responses and thrown not-found errors', async () => {
  for (const auditMissingThrows of [false, true]) {
    const f = fixture({ auditMissingThrows });
    const id = randomUUID();
    await f.ops.load(id, 1);
    f.analyse(f.dead[0]);
    const result = await f.ops.reset(id, 1);
    assert.equal(result.deadLetterRemoved, 1);
    assert.equal(result.analysesRemoved, 1);
    assert.equal(result.releaseAuditsDeleted, 0);
  }
});

test('empty audit responses without numeric 404 block reset before any mutation', async () => {
  for (const statusCode of [undefined, 200, 204, 401, 403, 429, 503, '404']) {
    const f = fixture({ auditResponse: new ItemResponse(undefined, {}, statusCode) });
    const id = randomUUID();
    await f.ops.load(id, 1);
    f.analyse(f.dead[0]);
    f.events.length = 0;
    await assert.rejects(f.ops.reset(id, 1), /without an explicit not-found/);
    assert.deepEqual(f.events, []);
    assert.equal(f.dead.length, 1);
    assert.equal(f.records.size, 1);
  }
});

test('an audit document still blocks reset even if its response also reports 404', async () => {
  const f = fixture({ auditResponse: new ItemResponse({ status: 'claimed' }, {}, 404) });
  const id = randomUUID();
  await f.ops.load(id, 1);
  f.events.length = 0;
  await assert.rejects(f.ops.reset(id, 1), /audit exists/);
  assert.deepEqual(f.events, []);
  assert.equal(f.dead.length, 1);
});

test('partial sends can be cleaned using the same precomputed batch identity without a retry', async () => {
  const f = fixture({ partialSend: 2 });
  const id = randomUUID();
  await assert.rejects(f.ops.load(id, 5), /uncertain send/);
  assert.equal(f.active.length, 2);
  assert.equal(f.events.filter(e => e === 'send').length, 1);
  const result = await f.ops.reset(id, 5);
  assert.equal(result.activeRemoved, 2);
  assert.equal(f.active.length, 0);
  assert.equal(result.analysesRemoved, 0);
});

test('conditional deletion failure is explicit and retry cleans remaining records without resending', async () => {
  const f = fixture({ deleteError: true });
  const id = randomUUID();
  await f.ops.load(id, 1);
  f.analyse(f.dead[0]);
  await assert.rejects(f.ops.reset(id, 1), /etag changed/);
  assert.equal(f.dead.length, 0);
  assert.equal(f.records.size, 1);
  f.options.deleteError = false;
  assert.equal((await f.ops.reset(id, 1)).analysesRemoved, 1);
  assert.equal(f.events.filter(e => e === 'send').length, 1);
});

test('more than fifty visible messages blocks the operation before any mutation', async () => {
  const f = fixture();
  for (let i = 0; i < 51; i++) f.add(planBatch(randomUUID(), 1)[0]);
  await assert.rejects(f.ops.reset(randomUUID(), 1), /50-message/);
  assert.equal(f.events.length, 0);
});
