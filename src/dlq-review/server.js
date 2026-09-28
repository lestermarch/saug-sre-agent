const { createApp } = require('./app');
const { readConfig } = require('./model');
const { createClients } = require('./azure');
const { createCosmosStore, createMockStore } = require('./store');
const { createBusGateway, createReleaseService } = require('./release');

const config = readConfig();
const clients = config.mode === 'azure' ? createClients(config) : null;
const store = clients ? createCosmosStore(clients.cosmos, config) : createMockStore(config);
const gateway = clients ? createBusGateway(clients.bus, config) : {
  async acquire() {
    return { async send() {}, async complete() {}, async close() {} };
  }
};
const release = createReleaseService({ store, gateway, config });
const app = createApp({ config, store, release });
const host = config.mode === 'mock' ? '127.0.0.1' : '0.0.0.0';
const server = app.listen(Number(process.env.PORT || 8080), host, () => {
  console.log(`DLQ review listening in ${config.mode} mode on ${host}:${server.address().port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(async error => {
      try {
        if (clients) {
          await clients.bus.close();
          clients.cosmos.dispose();
        }
        process.exitCode = error ? 1 : 0;
      } catch (closeError) {
        console.error({ event: 'dlq_shutdown_failed', code: closeError.code || closeError.name });
        process.exitCode = 1;
      }
    });
  });
}
