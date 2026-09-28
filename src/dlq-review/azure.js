const { ManagedIdentityCredential, DefaultAzureCredential } = require('@azure/identity');
const { CosmosClient } = require('@azure/cosmos');
const { ServiceBusClient } = require('@azure/service-bus');

function createClients(config, { managedIdentity = Boolean(process.env.CONTAINER_APP_NAME) } = {}) {
  // No client ID: runtime data access deliberately uses the system-assigned identity.
  const credential = managedIdentity ?
    new ManagedIdentityCredential() : new DefaultAzureCredential();
  return {
    cosmos: new CosmosClient({
      endpoint: config.cosmosEndpoint, aadCredentials: credential,
      connectionPolicy: { requestTimeout: 10000, retryOptions: { maxRetryAttemptCount: 3, maxWaitTimeInSeconds: 10 } }
    }),
    bus: new ServiceBusClient(config.namespace, credential, {
      retryOptions: { maxRetries: 0, timeoutInMs: 10000 }
    })
  };
}

module.exports = { createClients };
