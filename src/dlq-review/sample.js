const { analysisId, bodyHash } = require('./model');

function sampleAnalysis(config, now = Date.now()) {
  return {
    schemaVersion: '1.0',
    id: analysisId(config.queueId, '1'),
    queueId: config.queueId,
    source: {
      namespace: config.namespace,
      queue: config.queue,
      sequenceNumber: '1',
      messageId: 'biscuit-order-demo-001',
      bodySha256: bodyHash('{"orderId":"DEMO-001","biscuits":12}'),
      enqueuedTimeUtc: new Date(now - 3600000).toISOString(),
      deadLetterReason: 'MaxDeliveryCountExceeded'
    },
    analysedAtUtc: new Date(now).toISOString(),
    expiresAtUtc: new Date(now + 3600000).toISOString(),
    summary: 'Fictional biscuit order failed while the inventory service was unavailable. Confirm recovery before retrying.',
    category: 'dependency',
    confidence: 0.8,
    evidence: ['Synthetic example: repeated inventory timeouts exhausted the delivery limit.'],
    recommendedAction: 'retry',
    prerequisites: [
      'Confirm the inventory service is healthy.',
      'Confirm this order has not already been processed and the consumer handles duplicate deliveries.'
    ],
    requiresHumanApproval: true,
    agent: { name: 'Service Bus DLQ Analyst', runId: 'local-synthetic-example' }
  };
}

module.exports = { sampleAnalysis };
