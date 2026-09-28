const test = require('node:test');
const assert = require('node:assert/strict');
const { createCosmosStore } = require('./store');
const { readConfig } = require('./model');
const { sampleAnalysis } = require('./sample');
const config = { ...readConfig({ DLQ_MODE: 'mock' }), cosmosDatabase: 'review' };

function fixture() {
  const documents = { analyses: new Map(), releases: new Map() };
  const calls = [];
  const client = {
    database(name) {
      assert.equal(name, config.cosmosDatabase);
      return {
        container(name) {
          return {
            async read() { calls.push(['metadata', name]); },
            item(id, partitionKey) {
              assert.equal(partitionKey, config.queueId);
              return {
                async read() {
                  calls.push(['read', name, id]);
                  if (!documents[name].has(id)) throw Object.assign(new Error('Not found'), { code: 404 });
                  return { resource: structuredClone(documents[name].get(id)) };
                },
                async replace(value, options) {
                  calls.push(['replace', name, value, options]);
                  const previous = documents[name].get(id);
                  if (options.accessCondition?.condition !== previous._etag) {
                    throw Object.assign(new Error('ETag mismatch'), { code: 412 });
                  }
                  const resource = { ...value, _etag: String(Number(previous._etag) + 1) };
                  documents[name].set(id, resource);
                  return { resource };
                }
              };
            },
            items: {
              async create(value) {
                calls.push(['create', name, value]);
                if (documents[name].has(value.id)) throw Object.assign(new Error('Conflict'), { code: 409 });
                const resource = { ...structuredClone(value), _etag: '1' };
                documents[name].set(value.id, resource);
                return { resource };
              },
              query(query, options) {
                calls.push(['query', name, query, options]);
                return { async fetchNext() {
                  return { resources: [...documents[name].values()], continuationToken: 'next-token' };
                } };
              }
            }
          };
        }
      };
    }
  };
  return { store: createCosmosStore(client, config), documents, calls };
}

test('Cosmos publish is create-only and validates before writing', async () => {
  const { store, calls } = fixture();
  const record = sampleAnalysis(config);
  await store.publish(record);
  await assert.rejects(store.publish(record), { code: 409 });
  await assert.rejects(store.publish({ ...record, requiresHumanApproval: false }), { status: 422 });
  assert.equal(calls.filter(c => c[0] === 'create').length, 2);
  assert.equal(calls.some(c => c[0] === 'replace'), false);
});

test('Cosmos list uses partition-scoped parameterised query and continuation', async () => {
  const { store, calls } = fixture();
  const record = sampleAnalysis(config);
  await store.publish(record);
  const page = await store.list('previous-token');
  assert.equal(page.items[0].analysis.id, record.id);
  assert.equal(page.items[0].release, null);
  assert.equal(page.next, 'next-token');
  const query = calls.find(c => c[0] === 'query');
  assert.equal(query[2].parameters[0].value, config.queueId);
  assert.equal(query[3].partitionKey, config.queueId);
  assert.equal(query[3].maxItemCount, 20);
  assert.equal(query[3].continuationToken, 'previous-token');
});

test('Cosmos release claim conflicts and audit writes require the exact ETag', async () => {
  const { store } = fixture();
  const claim = await store.claimRelease({ id: 'id', queueId: config.queueId, status: 'claimed' });
  await assert.rejects(store.claimRelease({ id: 'id', queueId: config.queueId }), { status: 409 });
  const sent = await store.saveRelease(claim, { status: 'sent' });
  assert.equal(sent._etag, '2');
  await assert.rejects(store.saveRelease(claim, { status: 'released' }), { code: 412 });
});

test('Cosmos errors other than missing items propagate without empty fallback', async () => {
  const failingClient = {
    database() { return { container() { return {
      item() { return { async read() { throw Object.assign(new Error('Forbidden'), { code: 403 }); } }; }
    }; } }; }
  };
  const store = createCosmosStore(failingClient, config);
  await assert.rejects(store.get('id'), { code: 403 });
});

test('Cosmos missing analysis is an explicit 404', async () => {
  const { store } = fixture();
  await assert.rejects(store.get('missing'), { status: 404 });
});
