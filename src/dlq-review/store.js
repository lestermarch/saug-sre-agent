const { ReviewError, documentOnly, validateAnalysis } = require('./model');
const { sampleAnalysis } = require('./sample');

function createCosmosStore(client, config) {
  const database = client.database(config.cosmosDatabase);
  const analyses = database.container(config.analysisContainer);
  const releases = database.container(config.releaseContainer);

  async function read(container, id) {
    try {
      const { resource } = await container.item(id, config.queueId).read();
      return resource || null;
    } catch (error) {
      if (error.code === 404) return null;
      throw error;
    }
  }

  return {
    async ready() {
      await Promise.all([analyses.read(), releases.read()]);
    },
    async list(continuationToken) {
      const { resources, continuationToken: next } = await analyses.items.query({
        query: 'SELECT * FROM c WHERE c.queueId = @queueId ORDER BY c.analysedAtUtc DESC',
        parameters: [{ name: '@queueId', value: config.queueId }]
      }, { partitionKey: config.queueId, maxItemCount: 20, continuationToken }).fetchNext();
      const items = await Promise.all(resources.map(async record => ({
        analysis: validateAnalysis(record, config),
        release: await read(releases, record.id)
      })));
      return { items, next };
    },
    async get(id) {
      const record = await read(analyses, id);
      if (!record) throw new ReviewError(404, 'This analysis was not found.');
      return {
        analysis: validateAnalysis(record, config),
        release: await read(releases, id)
      };
    },
    async publish(record) {
      const analysis = validateAnalysis(record, config);
      // Create, never upsert: the agent must not rewrite evidence a human has reviewed.
      await analyses.items.create(analysis);
      return analysis;
    },
    async claimRelease(record) {
      try {
        const { resource } = await releases.items.create(record);
        return resource;
      } catch (error) {
        if (error.code === 409) {
          throw new ReviewError(409, 'A release attempt already exists. Check the audit record before taking further action.');
        }
        throw error;
      }
    },
    async saveRelease(record, changes) {
      const { resource } = await releases.item(record.id, record.queueId).replace({
        ...documentOnly(record), ...changes
      }, { accessCondition: { type: 'IfMatch', condition: record._etag } });
      return resource;
    }
  };
}

function createMockStore(config, records = [sampleAnalysis(config)]) {
  const analyses = new Map(records.map(record => [record.id, structuredClone(record)]));
  const releases = new Map();
  return {
    async ready() {},
    async list() {
      return { items: [...analyses.values()].map(analysis => ({
        analysis: structuredClone(analysis), release: structuredClone(releases.get(analysis.id) || null)
      })) };
    },
    async get(id) {
      const analysis = analyses.get(id);
      if (!analysis) throw new ReviewError(404, 'This analysis was not found.');
      return { analysis: structuredClone(analysis), release: structuredClone(releases.get(id) || null) };
    },
    async claimRelease(record) {
      if (releases.has(record.id)) throw new ReviewError(409, 'A release attempt already exists.');
      const saved = { ...structuredClone(record), _etag: '1' };
      releases.set(record.id, saved);
      return structuredClone(saved);
    },
    async saveRelease(record, changes) {
      if (releases.get(record.id)?._etag !== record._etag) {
        throw new ReviewError(409, 'The audit record has changed. Refer it for reconciliation.');
      }
      const saved = { ...record, ...changes, _etag: String(Number(record._etag) + 1) };
      releases.set(record.id, structuredClone(saved));
      return structuredClone(saved);
    }
  };
}

module.exports = { createCosmosStore, createMockStore };
