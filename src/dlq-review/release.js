const { ReviewError, bodyHash, messageBodyType, releaseBlock, validateAnalysis } = require('./model');

function replayMessage(message, replayMessageId) {
  // An annotated message preserves AMQP value-vs-data encoding, including strings.
  const copy = { body: message.body, bodyType: messageBodyType(message), properties: { messageId: replayMessageId } };
  for (const name of ['contentType', 'correlationId', 'subject', 'to', 'replyTo']) {
    if (message[name] !== undefined) copy.properties[name] = message[name];
  }
  if (message.replyToSessionId !== undefined) copy.properties.replyToGroupId = message.replyToSessionId;
  const encoding = message._rawAmqpMessage.properties?.contentEncoding;
  if (encoding !== undefined) copy.properties.contentEncoding = encoding;
  // TTL, delivery count and dead-letter broker annotations must not follow the replay.
  copy.applicationProperties = { ...message.applicationProperties };
  delete copy.applicationProperties.DeadLetterReason;
  delete copy.applicationProperties.DeadLetterErrorDescription;
  copy.applicationProperties['dlq-original-message-id'] = String(message.messageId);
  copy.applicationProperties['dlq-original-sequence-number'] = message.sequenceNumber.toString();
  return copy;
}

function createBusGateway(client, config, logger = console) {
  return {
    async acquire(source) {
      const receiver = client.createReceiver(config.queue, {
        subQueueType: 'deadLetter', receiveMode: 'peekLock',
        skipParsingBodyAsJson: true, skipConvertingDate: true,
        maxAutoLockRenewalDurationInMs: 60000
      });
      const held = [];
      let target;
      try {
        // Active DLQ messages cannot be received directly by sequence number.
        // Hold a bounded batch so abandoned messages cannot be received repeatedly.
        const deadline = Date.now() + 15000;
        while (held.length < 50 && Date.now() < deadline) {
          const messages = await receiver.receiveMessages(Math.min(10, 50 - held.length), {
            maxWaitTimeInMs: Math.min(2000, Math.max(1, deadline - Date.now()))
          });
          if (!messages.length) break;
          held.push(...messages);
          target = messages.find(message => message.sequenceNumber.toString() === source.sequenceNumber);
          if (target) break;
        }
        for (const message of held) {
          if (message !== target) await receiver.abandonMessage(message);
        }
        if (!target) {
          throw new ReviewError(409, 'The message was not found in the bounded DLQ scan. It may be locked, removed or beyond the first 50 messages.');
        }
        messageBodyType(target);
        if (String(target.messageId) !== source.messageId ||
            target.enqueuedTimeUtc.toISOString() !== source.enqueuedTimeUtc ||
            bodyHash(target.body) !== source.bodySha256 || target.sessionId) {
          throw new ReviewError(409, 'The live message does not match the reviewed evidence or uses an unsupported session.');
        }
        await receiver.renewMessageLock(target);
        return {
          async send(replayMessageId) {
            const sender = client.createSender(config.queue);
            try {
              await sender.sendMessages(replayMessage(target, replayMessageId));
            } finally {
              await sender.close();
            }
          },
          async complete() { await receiver.completeMessage(target); },
          async close() { await receiver.close(); }
        };
      } catch (error) {
        try {
          await receiver.close();
        } catch (closeError) {
          logger.error({ event: 'dlq_receiver_close_failed', code: closeError.code || closeError.name });
        }
        throw error;
      }
    }
  };
}

function createReleaseService({ store, gateway, config, logger = console, now = () => Date.now() }) {
  return async function release(id, actor, reason) {
    if (config.demoReadOnly) throw new ReviewError(403, 'This public demo is read-only. Messages cannot be released.');
    if (!config.releaseEnabled) throw new ReviewError(403, 'Live message release is disabled.');
    const current = await store.get(id);
    const analysis = validateAnalysis(current.analysis, config);
    const block = releaseBlock(analysis, current.release, now());
    if (block) throw new ReviewError(409, block);

    let audit = await store.claimRelease({
      id, queueId: config.queueId,
      status: 'claimed',
      actor, reason,
      analysisRunId: analysis.agent.runId,
      analysisBodySha256: analysis.source.bodySha256,
      replayMessageId: `dlq-${id}`,
      startedAtUtc: new Date(now()).toISOString(),
      updatedAtUtc: new Date(now()).toISOString()
    });
    let lease;
    let stage = 'acquire';
    try {
      lease = await gateway.acquire(analysis.source);
      stage = 'send';
      audit = await store.saveRelease(audit, { status: 'sending', updatedAtUtc: new Date(now()).toISOString() });
      await lease.send(audit.replayMessageId);
      stage = 'record-send';
      audit = await store.saveRelease(audit, { status: 'sent', updatedAtUtc: new Date(now()).toISOString() });
      stage = 'complete';
      await lease.complete();
      stage = 'record-completion';
      audit = await store.saveRelease(audit, { status: 'released', updatedAtUtc: new Date(now()).toISOString() });
      return audit;
    } catch (error) {
      logger.error({ event: 'dlq_release_failed', id, stage, code: error.code || error.name });
      try {
        await store.saveRelease(audit, {
          status: 'needs_reconciliation', failedStage: stage,
          updatedAtUtc: new Date(now()).toISOString()
        });
      } catch (auditError) {
        logger.error({ event: 'dlq_release_audit_failed', id, stage, code: auditError.code || auditError.name });
      }
      if (stage === 'acquire' && error instanceof ReviewError) throw error;
      throw new ReviewError(503, 'The release could not be confirmed. Do not retry. Refer the audit record for reconciliation.');
    } finally {
      if (lease) {
        try {
          await lease.close();
        } catch (error) {
          logger.error({ event: 'dlq_release_close_failed', id, code: error.code || error.name });
        }
      }
    }
  };
}

module.exports = { createBusGateway, createReleaseService, replayMessage };
