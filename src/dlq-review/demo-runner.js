const { readConfig, ReviewError } = require('./model');
const { createClients } = require('./azure');
const { createDemoOperations, planBatch } = require('./demo');

async function main(args = process.argv.slice(2)) {
  const [action, batchId, countText, confirmation] = args;
  if (action === 'help' && args.length === 1) {
    console.log('Operator-only job: load|status|reset <batch UUID> <count 1-10> <CONFIRM_DEMO_LOAD|CONFIRM_DEMO_RESET for writes>.');
    return;
  }
  if (!['load', 'status', 'reset'].includes(action) || !/^(10|[1-9])$/.test(countText || '') ||
      (action === 'status' ? args.length !== 3 : args.length !== 4 || confirmation !== `CONFIRM_DEMO_${action.toUpperCase()}`)) {
    throw new ReviewError(400, 'Invalid arguments or missing explicit operator confirmation.');
  }
  planBatch(batchId, Number(countText));
  if (process.env.DLQ_DEMO_OPERATOR_JOB !== 'true') {
    throw new ReviewError(403, 'Run this operator-only command in the dedicated demo job.');
  }
  const config = readConfig();
  if (config.mode !== 'azure') throw new ReviewError(400, 'The operator job requires explicit Azure scope.');
  const clients = createClients(config, { managedIdentity: true });
  try {
    const operations = createDemoOperations({ ...clients, config });
    const result = await operations[action](batchId, Number(countText));
    console.log(JSON.stringify({ event: 'dlq_demo_result', ...result }));
  } finally {
    await clients.bus.close();
    clients.cosmos.dispose();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(JSON.stringify({
      event: 'dlq_demo_failed',
      code: error instanceof ReviewError ? error.status : error.code || error.name,
      message: error instanceof ReviewError ? error.message :
        'The operation failed or is partial. Check identity, private networking and the saved batch. No automatic rollback or retry was performed.'
    }));
    process.exitCode = 1;
  });
}

module.exports = { main };
