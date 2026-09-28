@description('Object/principal ID of the existing identity authorised to inspect the DLQ and create analyses.')
param principalId string

param serviceBusName string
param cosmosName string
param queueName string = 'biscuit-orders'
param databaseName string = 'dlq-review'
param analysisContainerName string = 'analyses'

var receiverRole = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0')
var analysisScope = '${cosmos.id}/dbs/${databaseName}/colls/${analysisContainerName}'

resource serviceBus 'Microsoft.ServiceBus/namespaces@2024-01-01' existing = {
  name: serviceBusName
}

resource queue 'Microsoft.ServiceBus/namespaces/queues@2024-01-01' existing = {
  parent: serviceBus
  name: queueName
}

resource cosmos 'Microsoft.DocumentDB/databaseAccounts@2024-11-15' existing = {
  name: cosmosName
}

resource receiver 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(queue.id, principalId, receiverRole)
  scope: queue
  properties: {
    principalId: principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: receiverRole
  }
}

resource analysisCreatorRole 'Microsoft.DocumentDB/databaseAccounts/sqlRoleDefinitions@2024-11-15' = {
  parent: cosmos
  name: guid(cosmos.id, 'dlq-analysis-creator')
  properties: {
    roleName: 'DLQ Analysis Creator'
    type: 'CustomRole'
    assignableScopes: [cosmos.id]
    permissions: [
      {
        dataActions: [
          'Microsoft.DocumentDB/databaseAccounts/readMetadata'
          'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/items/create'
        ]
      }
    ]
  }
}

resource analysisCreator 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments@2024-11-15' = {
  parent: cosmos
  name: guid(cosmos.id, databaseName, analysisContainerName, principalId, 'analysis-creator')
  properties: {
    principalId: principalId
    roleDefinitionId: analysisCreatorRole.id
    scope: analysisScope
  }
}

output analystPrincipalId string = principalId
output queueResourceId string = queue.id
output serviceBusRoleAssignmentId string = receiver.id
output cosmosAnalysisScope string = analysisScope
output cosmosRoleDefinitionId string = analysisCreatorRole.id
output cosmosRoleAssignmentId string = analysisCreator.id
