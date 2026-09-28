param jobName string
param location string = 'swedencentral'
param managedEnvironmentId string
param registryServer string
param registryIdentityId string
param image string
param serviceBusName string
param queueName string = 'biscuit-orders'
param cosmosName string
param databaseName string = 'dlq-review'
param analysisContainerName string = 'analyses'
param releaseContainerName string = 'releases'

resource cosmos 'Microsoft.DocumentDB/databaseAccounts@2024-11-15' existing = {
  name: cosmosName
}
resource job 'Microsoft.App/jobs@2025-01-01' = {
  name: jobName
  location: location
  tags: { component: 'dlq-demo-operator' }
  identity: {
    type: 'SystemAssigned, UserAssigned'
    userAssignedIdentities: { '${registryIdentityId}': {} }
  }
  properties: {
    environmentId: managedEnvironmentId
    configuration: {
      triggerType: 'Manual'
      replicaTimeout: 600
      replicaRetryLimit: 0
      manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 }
      registries: [{ server: registryServer, identity: registryIdentityId }]
    }
    template: {
      containers: [
        {
          name: 'dlq-demo'
          image: image
          command: ['node', 'demo-runner.js']
          args: ['help']
          resources: { cpu: json('0.5'), memory: '1Gi' }
          env: [
            { name: 'DLQ_MODE', value: 'azure' }
            { name: 'DLQ_DEMO_OPERATOR_JOB', value: 'true' }
            { name: 'SERVICEBUS_NAMESPACE', value: '${serviceBusName}.servicebus.windows.net' }
            { name: 'SERVICEBUS_QUEUE', value: queueName }
            { name: 'COSMOS_ENDPOINT', value: cosmos.properties.documentEndpoint }
            { name: 'COSMOS_DATABASE', value: databaseName }
            { name: 'COSMOS_ANALYSIS_CONTAINER', value: analysisContainerName }
            { name: 'COSMOS_RELEASE_CONTAINER', value: releaseContainerName }
          ]
        }
      ]
    }
  }
}
module roles 'dlq-demo-roles.bicep' = {
  name: '${jobName}-roles'
  params: {
    principalId: job.identity.principalId
    serviceBusName: serviceBusName
    queueName: queueName
    cosmosName: cosmosName
    databaseName: databaseName
    analysisContainerName: analysisContainerName
    releaseContainerName: releaseContainerName
  }
}
output jobName string = job.name
output principalId string = job.identity.principalId
