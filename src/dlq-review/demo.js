const { createHash } = require('node:crypto');
const { ReviewError, analysisId, bodyHash, messageBodyType, validateAnalysis } = require('./model');

const LIMIT = 50;
const REASON = 'DemoDependencyUnavailable';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function planBatch(batchId, count) {
  if (!UUID.test(batchId || '') || !Number.isInteger(count) || count < 1 || count > 10) {
    throw new ReviewError(400, 'Use a lowercase UUID batch ID and a message count from 1 to 10.');
  }
  return Array.from({ length: count }, (_, index) => {
    const hex = createHash('sha256').update(`dlq-demo-v1\n${batchId}\n${index}`).digest('hex');
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    const body = Buffer.from(JSON.stringify({ demo: true, batchId, orderId: `DEMO-${index + 1}`, biscuits: index + 1 }));
    return {
      messageId: `demo-${id}`, body, contentType: 'application/json',
      applicationProperties: { demoBatchId: batchId, demoSchemaVersion: '1' }
    };
  });
}

function assertOwned(message, expected, batchId) {
  messageBodyType(message);
  if (!expected || String(message.messageId) !== expected.messageId ||
      bodyHash(message.body) !== bodyHash(expected.body) ||
      message.applicationProperties?.demoBatchId !== batchId ||
      message.applicationProperties?.demoSchemaVersion !== '1' || message.sessionId) {
    throw new ReviewError(409, 'A matching message ID has unexpected body or batch ownership. Nothing further will be removed.');
  }
}

function createDemoOperations({ bus, cosmos, config, now = Date.now }) {
  const database = cosmos.database(config.cosmosDatabase);
  const analyses = database.container(config.analysisContainer);
  const releases = database.container(config.releaseContainer);

  function receiver(subQueueType) {
    return bus.createReceiver(config.queue, {
      ...(subQueueType ? { subQueueType } : {}), receiveMode: 'peekLock',
      skipParsingBodyAsJson: true, skipConvertingDate: true,
      maxAutoLockRenewalDurationInMs: 60000
    });
  }

  async function snapshot(subQueueType) {
    const reader = receiver(subQueueType);
    try {
      const messages = await reader.peekMessages(LIMIT + 1, { abortSignal: AbortSignal.timeout(10000) });
      if (messages.length > LIMIT) throw new ReviewError(409, 'The queue exceeds the 50-message demo scan limit. Use a separate operator workflow.');
      return messages;
    } finally {
      await reader.close();
    }
  }

  async function recordsFor(planned) {
    const { resources } = await analyses.items.query({
      query: 'SELECT TOP 51 * FROM c WHERE c.queueId = @queueId AND ARRAY_CONTAINS(@messageIds, c.source.messageId)',
      parameters: [
        { name: '@queueId', value: config.queueId },
        { name: '@messageIds', value: planned.map(item => item.messageId) }
      ]
    }, { partitionKey: config.queueId, maxItemCount: 51, abortSignal: AbortSignal.timeout(10000) }).fetchAll();
    if (resources.length > LIMIT) throw new ReviewError(409, 'Too many matching analysis records for a demo reset.');
    for (const record of resources) {
      const analysis = validateAnalysis(record, config);
      const expected = planned.find(item => item.messageId === analysis.source.messageId);
      if (!expected || analysis.source.bodySha256 !== bodyHash(expected.body) || !record._etag) {
        throw new ReviewError(409, 'A matching analysis has unexpected ownership or no ETag. Refer it for manual review.');
      }
    }
    return resources;
  }

  async function assertNoAudit(id) {
    try {
      const { resource, statusCode } = await releases.item(id, config.queueId).read({ abortSignal: AbortSignal.timeout(10000) });
      if (resource) throw new ReviewError(409, 'A release audit exists for this batch. Reset is blocked; retain the audit and reconcile manually.');
      if (statusCode === 404) return;
      throw new ReviewError(503, 'Audit lookup returned no document without an explicit not-found response.');
    } catch (error) {
      if (error.code !== 404) throw error;
    }
  }

  async function inspect(batchId, count) {
    const planned = planBatch(batchId, count);
    const [active, deadLetters, records] = await Promise.all([snapshot(), snapshot('deadLetter'), recordsFor(planned)]);
    const expected = new Map(planned.map(item => [item.messageId, item]));
    const owned = messages => messages.filter(message => expected.has(String(message.messageId))).map(message => {
      assertOwned(message, expected.get(String(message.messageId)), batchId);
      return message;
    });
    const activeOwned = owned(active);
    const deadOwned = owned(deadLetters);
    return { planned, active, deadLetters, activeOwned, deadOwned, records };
  }

  async function settleTargets(subQueueType, targets, planned, batchId, operation) {
    if (!targets.length) return 0;
    const reader = receiver(subQueueType);
    const expected = new Map(planned.map(item => [item.messageId, item]));
    const pending = new Set(targets.map(item => item.sequenceNumber.toString()));
    const held = [];
    let scanned = 0;
    let completed = 0;
    const deadline = now() + 30000;
    try {
      while (pending.size && scanned < LIMIT && now() < deadline) {
        const messages = await reader.receiveMessages(Math.min(10, LIMIT - scanned), {
          maxWaitTimeInMs: Math.min(2000, Math.max(1, deadline - now())),
          abortSignal: AbortSignal.timeout(10000)
        });
        if (!messages.length) break;
        scanned += messages.length;
        held.push(...messages);
        for (const message of messages) {
          const sequence = message.sequenceNumber.toString();
          if (!pending.has(sequence)) continue;
          const original = targets.find(item => item.sequenceNumber.toString() === sequence);
          assertOwned(message, expected.get(String(original.messageId)), batchId);
          if (operation === 'load') {
            await reader.deadLetterMessage(message, {
              deadLetterReason: REASON,
              deadLetterErrorDescription: 'Synthetic demo failure created by the human-operated load script.'
            });
          } else {
            await reader.completeMessage(message);
          }
          held.splice(held.indexOf(message), 1);
          pending.delete(sequence);
          completed++;
        }
      }
      if (pending.size) throw new ReviewError(409, 'Some batch messages could not be locked within the bounded scan. The operation is partial; stop other consumers and inspect the batch.');
      return completed;
    } finally {
      // Unrelated messages are never settled; abandoning a raced lock can increment delivery count.
      try {
        const outcomes = await Promise.allSettled(held.map(message => reader.abandonMessage(message)));
        if (outcomes.some(result => result.status === 'rejected')) {
          throw new ReviewError(503, 'Not all held locks could be abandoned. Inspect the batch and broker state before retrying.');
        }
      } finally {
        await reader.close();
      }
    }
  }

  return {
    async status(batchId, count) {
      const state = await inspect(batchId, count);
      return {
        action: 'status', batchId, count, active: state.activeOwned.length,
        deadLetter: state.deadOwned.length, analyses: state.records.length,
        coverage: 'At most 50 peeked messages per queue. Locked, deferred or concurrently changing messages may prevent complete cleanup.'
      };
    },
    async load(batchId, count) {
      const state = await inspect(batchId, count);
      if (state.active.length || state.deadLetters.length || state.records.length) {
        throw new ReviewError(409, 'Load requires an empty, exclusively used queue/DLQ and a new batch. No messages were sent.');
      }
      const sender = bus.createSender(config.queue);
      try {
        await sender.sendMessages(state.planned, { abortSignal: AbortSignal.timeout(10000) });
      } finally {
        await sender.close();
      }
      const sent = await snapshot();
      const expected = new Map(state.planned.map(item => [item.messageId, item]));
      const targets = sent.filter(item => expected.has(String(item.messageId)));
      if (targets.length !== count) throw new ReviewError(409, 'Not all sent messages were observed. Load is partial; use Status/Reset with the saved batch, not a new Load.');
      for (const message of targets) assertOwned(message, expected.get(String(message.messageId)), batchId);
      await settleTargets(undefined, targets, state.planned, batchId, 'load');
      const final = await inspect(batchId, count);
      if (final.deadOwned.length !== count || final.activeOwned.length) {
        throw new ReviewError(409, 'Not all batch messages were observed in the DLQ. Inspect the partial load before running the agent.');
      }
      return { action: 'load', batchId, count, deadLetter: final.deadOwned.length, analysesCreated: 0 };
    },
    async reset(batchId, count) {
      const state = await inspect(batchId, count);
      const ids = new Set([
        ...state.records.map(record => record.id),
        ...state.activeOwned.concat(state.deadOwned).map(message => analysisId(config.queueId, message.sequenceNumber.toString()))
      ]);
      for (const id of ids) await assertNoAudit(id);
      const activeRemoved = await settleTargets(undefined, state.activeOwned, state.planned, batchId, 'reset');
      const deadLetterRemoved = await settleTargets('deadLetter', state.deadOwned, state.planned, batchId, 'reset');
      let analysesRemoved = 0;
      let analysesAlreadyAbsent = 0;
      for (const record of state.records) {
        await assertNoAudit(record.id);
        try {
          await analyses.item(record.id, config.queueId).delete({
            accessCondition: { type: 'IfMatch', condition: record._etag },
            abortSignal: AbortSignal.timeout(10000)
          });
          analysesRemoved++;
        } catch (error) {
          if (error.code !== 404) throw error;
          analysesAlreadyAbsent++;
        }
      }
      const final = await inspect(batchId, count);
      if (final.activeOwned.length || final.deadOwned.length || final.records.length) {
        throw new ReviewError(409, 'Batch data remains or reappeared. Reset is incomplete; stop concurrent producers, consumers and the agent.');
      }
      return { action: 'reset', batchId, count, activeRemoved, deadLetterRemoved, analysesRemoved, analysesAlreadyAbsent, releaseAuditsDeleted: 0 };
    }
  };
}

module.exports = { planBatch, assertOwned, createDemoOperations };
