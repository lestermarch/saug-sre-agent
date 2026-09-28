const { readFile, stat } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { ReviewError, readConfig, validateAnalysis } = require('./model');
const { peek, sourceEvidence } = require('./evidence');
const { sampleAnalysis } = require('./sample');
const { createClients } = require('./azure');
const { createCosmosStore } = require('./store');

async function seed(bus, store, config) {
  const receiver = bus.createReceiver(config.queue, { receiveMode: 'peekLock', skipParsingBodyAsJson: true, skipConvertingDate: true });
  const deadLetters = bus.createReceiver(config.queue, { subQueueType: 'deadLetter', skipParsingBodyAsJson: true, skipConvertingDate: true });
  const sender = bus.createSender(config.queue);
  try {
    if ((await receiver.peekMessages(1)).length || (await deadLetters.peekMessages(1)).length) {
      throw new ReviewError(409, 'Seeding requires an empty, exclusively used demo queue and DLQ.');
    }
    const messageId = `demo-${randomUUID()}`;
    await sender.sendMessages({
      messageId, body: Buffer.from('{"orderId":"DEMO-001","biscuits":12}'), contentType: 'application/json'
    });
    const messages = await receiver.receiveMessages(10, { maxWaitTimeInMs: 5000 });
    const target = messages.find(message => String(message.messageId) === messageId);
    for (const message of messages) {
      if (message !== target) await receiver.abandonMessage(message);
    }
    if (!target) throw new ReviewError(409, 'The synthetic message could not be locked. Seeding is incomplete; inspect the demo queue.');
    await receiver.deadLetterMessage(target, {
      deadLetterReason: 'DemoDependencyUnavailable',
      deadLetterErrorDescription: 'Synthetic failure for the human review demonstration.'
    });
    const peeked = await deadLetters.peekMessages(50);
    const deadLetter = peeked.find(message => String(message.messageId) === messageId);
    if (!deadLetter) throw new ReviewError(409, 'The synthetic DLQ message could not be observed. No analysis was published.');
    const analysis = {
      ...sampleAnalysis(config),
      ...sourceEvidence(deadLetter, config),
      summary: 'Synthetic demo message intentionally dead-lettered by the seed tool. It does not represent a diagnosed customer incident.',
      evidence: ['Seed tool observed this exact synthetic message in the DLQ after deliberately dead-lettering it.'],
      agent: { name: 'Synthetic demo seed (not an AI analysis)', runId: messageId }
    };
    await store.publish(analysis);
    return { analysisId: analysis.id, messageId, outcome: 'Synthetic DLQ message and Cosmos analysis created.' };
  } finally {
    await Promise.all([receiver.close(), deadLetters.close(), sender.close()]);
  }
}

async function main(args = process.argv.slice(2)) {
  const [command, argument] = args;
  if (command === 'sample') {
    if (args.length !== 1) throw new ReviewError(400, 'Usage: node tools.js sample');
    const config = readConfig({ DLQ_MODE: 'mock' });
    console.log(JSON.stringify(sampleAnalysis(config), null, 2));
    return;
  }
  if (!['peek', 'publish', 'seed'].includes(command)) {
    throw new ReviewError(400, 'Usage: node tools.js sample | peek | publish <JSON file> | seed --confirm-demo-seed');
  }
  if ((command === 'peek' && args.length !== 1) ||
      (command === 'publish' && (args.length !== 2 || !argument)) ||
      (command === 'seed' && (args.length !== 2 || argument !== '--confirm-demo-seed'))) {
    throw new ReviewError(400, 'Invalid arguments. Seeding requires the explicit --confirm-demo-seed flag.');
  }
  const config = readConfig();
  if (config.mode !== 'azure') throw new ReviewError(400, 'This command requires DLQ_MODE=azure and an explicitly configured Azure target.');
  const clients = createClients(config);
  const store = createCosmosStore(clients.cosmos, config);
  try {
    let result;
    if (command === 'peek') result = await peek(clients.bus, config);
    if (command === 'publish') {
      if ((await stat(argument)).size > 65536) throw new ReviewError(422, 'The analysis file exceeds 64 KiB.');
      const analysis = validateAnalysis(JSON.parse(await readFile(argument, 'utf8')), config);
      await store.publish(analysis);
      result = { analysisId: analysis.id, outcome: 'Analysis created. No message was changed.' };
    }
    if (command === 'seed') result = await seed(clients.bus, store, config);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await clients.bus.close();
    clients.cosmos.dispose();
  }
}

if (require.main === module) {
  main().catch(error => {
    // Azure error objects may contain request content; never dump them wholesale.
    const detail = error instanceof ReviewError ? error.message :
      error instanceof SyntaxError ? 'The input is not valid JSON.' :
        'Check environment configuration, input file, identity, scope, connectivity and existing records.';
    console.error(`DLQ tool failed (${error.code || error.name}). ${detail}`);
    process.exitCode = 1;
  });
}

module.exports = { main, peek, seed, sourceEvidence };
