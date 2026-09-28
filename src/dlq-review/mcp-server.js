const { readConfig } = require('./model');
const { createClients } = require('./azure');
const { createMcpApp, readMcpConfig } = require('./mcp');

const config = readConfig();
if (config.mode !== 'azure') throw new Error('The hosted MCP server requires Azure mode.');
const mcpConfig = readMcpConfig();
const clients = createClients(config);
const analyses = clients.cosmos.database(config.cosmosDatabase).container(config.analysisContainer);
const mcp = createMcpApp({ config, ...mcpConfig, bus: clients.bus, analyses });
const server = mcp.app.listen(Number(process.env.PORT || 8080), '0.0.0.0', () => {
  console.info('DLQ MCP server listening; authenticated synthetic-data-only mode.');
});
server.requestTimeout = 20000;
server.headersTimeout = 10000;

async function shutdown() {
  const deadline = setTimeout(() => process.exit(1), 15000).unref();
  server.close();
  try {
    await mcp.close();
    await clients.bus.close();
    clients.cosmos.dispose();
    clearTimeout(deadline);
  } catch {
    console.error('DLQ MCP shutdown failed.');
    process.exitCode = 1;
  }
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
