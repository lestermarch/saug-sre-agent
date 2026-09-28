param appName string
param location string = 'swedencentral'
param tags object = {}
param managedEnvironmentName string
param registryServer string
param registryIdentityId string
@description('Immutable, remotely built MCP container image. No placeholder is deployed.')
param image string
param serviceBusName string
param cosmosName string
param queueName string = 'biscuit-orders'
param databaseName string = 'dlq-review'
param analysisContainerName string = 'analyses'

@secure()
@minLength(43)
param mcpApiKey string

resource environment 'Microsoft.App/managedEnvironments@2025-01-01' existing = {
  name: managedEnvironmentName
}
resource cosmos 'Microsoft.DocumentDB/databaseAccounts@2024-11-15' existing = {
  name: cosmosName
}

resource app 'Microsoft.App/containerApps@2025-01-01' = {
  name: appName
  location: location
  tags: union(tags, { component: 'dlq-mcp' })
  identity: {
    type: 'SystemAssigned, UserAssigned'
    userAssignedIdentities: {
      '${registryIdentityId}': {}
    }
  }
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 8080
        allowInsecure: false
        transport: 'auto'
        traffic: [{ latestRevision: true, weight: 100 }]
      }
      registries: [{ server: registryServer, identity: registryIdentityId }]
      secrets: [{ name: 'mcp-api-key', value: mcpApiKey }]
    }
    template: {
      containers: [
        {
          name: 'dlq-mcp'
          image: image
          resources: { cpu: json('0.5'), memory: '1Gi' }
          env: [
            { name: 'PORT', value: '8080' }
            { name: 'DLQ_MODE', value: 'azure' }
            { name: 'DLQ_RELEASE_ENABLED', value: 'false' }
            { name: 'SERVICEBUS_NAMESPACE', value: '${serviceBusName}.servicebus.windows.net' }
            { name: 'SERVICEBUS_QUEUE', value: queueName }
            { name: 'COSMOS_ENDPOINT', value: cosmos.properties.documentEndpoint }
            { name: 'COSMOS_DATABASE', value: databaseName }
            { name: 'COSMOS_ANALYSIS_CONTAINER', value: analysisContainerName }
            { name: 'DLQ_MCP_API_KEY', secretRef: 'mcp-api-key' }
            { name: 'DLQ_MCP_HOST', value: '${appName}.${environment.properties.defaultDomain}' }
          ]
          probes: [
            {
              type: 'Liveness'
              httpGet: { path: '/health/live', port: 8080, scheme: 'HTTP' }
              initialDelaySeconds: 10
              periodSeconds: 20
              timeoutSeconds: 5
            }
            {
              type: 'Readiness'
              httpGet: { path: '/health/ready', port: 8080, scheme: 'HTTP' }
              initialDelaySeconds: 10
              periodSeconds: 20
              timeoutSeconds: 5
            }
          ]
        }
      ]
      // MCP observations are bounded, in-memory and invalidated on restart.
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
}

module dataRoles 'dlq-analyst-rbac.bicep' = {
  name: '${appName}-data-roles'
  params: {
    principalId: app.identity.principalId
    serviceBusName: serviceBusName
    cosmosName: cosmosName
    queueName: queueName
    databaseName: databaseName
    analysisContainerName: analysisContainerName
  }
}

output appName string = app.name
output principalId string = app.identity.principalId
output endpoint string = 'https://${app.properties.configuration.ingress.fqdn}/mcp'
output cosmosRoleDefinitionId string = dataRoles.outputs.cosmosRoleDefinitionId
