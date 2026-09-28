const { analysisId, bodyHash, messageBodyType } = require('./model');

function sourceEvidence(message, config) {
  messageBodyType(message);
  return {
    id: analysisId(config.queueId, message.sequenceNumber.toString()),
    queueId: config.queueId,
    source: {
      namespace: config.namespace,
      queue: config.queue,
      sequenceNumber: message.sequenceNumber.toString(),
      messageId: String(message.messageId),
      bodySha256: bodyHash(message.body),
      enqueuedTimeUtc: message.enqueuedTimeUtc.toISOString(),
      deadLetterReason: String(message.deadLetterReason || '').slice(0, 256)
    }
  };
}

async function peek(bus, config, options = {}) {
  const receiver = bus.createReceiver(config.queue, {
    subQueueType: 'deadLetter', skipParsingBodyAsJson: true, skipConvertingDate: true
  });
  try {
    const messages = await receiver.peekMessages(50, options);
    return {
      observedAtUtc: new Date().toISOString(),
      coverage: 'Bounded peek of at most 50 messages; not a complete queue inventory.',
      messages: messages.map(message => sourceEvidence(message, config))
    };
  } finally {
    await receiver.close();
  }
}

module.exports = { peek, sourceEvidence };
