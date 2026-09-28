param namePrefix string
param location string
param tags object
param managedEnvironmentId string
param registryServer string
param registryIdentityId string
param virtualNetworkId string
param privateEndpointSubnetId string

@description('Existing single-tenant Entra app registration for the human review UI. Empty leaves access blocked.')
param authClientId string = ''

@secure()
param authClientSecret string = ''

@description('Comma-separated Entra user object IDs allowed to review and release. Do not include application identities.')
param operatorObjectIds string = ''

@description('Explicit opt-in to live release, after authentication and replay safety checks.')
param releaseEnabled bool = false

@description('Explicit opt-in to public read-only demo access. Use synthetic data only; all releases are blocked.')
param demoReadOnly bool = false

var authConfigured = !empty(authClientId) && !empty(authClientSecret) && !empty(operatorObjectIds)
var authEnabled = authConfigured && !demoReadOnly
var operatorIds = filter(map(split(operatorObjectIds, ','), id => trim(id)), id => !empty(id))

resource serviceBus 'Microsoft.ServiceBus/namespaces@2024-01-01' = {
  name: '${namePrefix}-messages'
  location: location
  tags: tags
  sku: {
    name: 'Standard'
    tier: 'Standard'
  }
  properties: {
    disableLocalAuth: true
    minimumTlsVersion: '1.2'
    publicNetworkAccess: 'Enabled'
  }
}

resource queue 'Microsoft.ServiceBus/namespaces/queues@2024-01-01' = {
  parent: serviceBus
  name: 'biscuit-orders'
  properties: {
    lockDuration: 'PT1M'
    maxSizeInMegabytes: 1024
    requiresSession: false
    requiresDuplicateDetection: true
    duplicateDetectionHistoryTimeWindow: 'P7D'
    defaultMessageTimeToLive: 'P14D'
    deadLetteringOnMessageExpiration: true
    maxDeliveryCount: 10
    enablePartitioning: false
  }
}

resource cosmos 'Microsoft.DocumentDB/databaseAccounts@2024-11-15' = {
  name: '${namePrefix}-cosmos'
  location: location
  tags: tags
  kind: 'GlobalDocumentDB'
  properties: {
    databaseAccountOfferType: 'Standard'
    disableLocalAuth: true
    minimalTlsVersion: 'Tls12'
    publicNetworkAccess: 'Disabled'
    enableAutomaticFailover: true
    consistencyPolicy: {
      defaultConsistencyLevel: 'Session'
    }
    capabilities: [
      { name: 'EnableServerless' }
    ]
    locations: [
      {
        locationName: location
        failoverPriority: 0
        isZoneRedundant: false
      }
    ]
  }
}

resource cosmosPrivateDnsZone 'Microsoft.Network/privateDnsZones@2024-06-01' = {
  name: 'privatelink.documents.azure.com'
  location: 'global'
  tags: tags
}

resource cosmosDnsLink 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = {
  parent: cosmosPrivateDnsZone
  name: '${namePrefix}-cosmos-link'
  location: 'global'
  properties: {
    registrationEnabled: false
    virtualNetwork: { id: virtualNetworkId }
  }
}

resource cosmosPrivateEndpoint 'Microsoft.Network/privateEndpoints@2024-05-01' = {
  name: '${namePrefix}-cosmos-pe'
  location: location
  tags: tags
  properties: {
    subnet: { id: privateEndpointSubnetId }
    privateLinkServiceConnections: [
      {
        name: 'cosmos-sql'
        properties: {
          privateLinkServiceId: cosmos.id
          groupIds: ['Sql']
        }
      }
    ]
  }
}

resource cosmosDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = {
  parent: cosmosPrivateEndpoint
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      {
        name: 'cosmos-sql'
        properties: { privateDnsZoneId: cosmosPrivateDnsZone.id }
      }
    ]
  }
}

resource database 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2024-11-15' = {
  parent: cosmos
  name: 'dlq-review'
  properties: {
    resource: {
      id: 'dlq-review'
    }
  }
}

resource analyses 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: database
  name: 'analyses'
  properties: {
    resource: {
      id: 'analyses'
      partitionKey: {
        paths: ['/queueId']
        kind: 'Hash'
        version: 2
      }
    }
  }
}

resource releases 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: database
  name: 'releases'
  properties: {
    resource: {
      id: 'releases'
      // No automatic TTL: removing a claim could permit a second release.
      partitionKey: {
        paths: ['/queueId']
        kind: 'Hash'
        version: 2
      }
    }
  }
}

resource app 'Microsoft.App/containerApps@2025-01-01' = {
  name: '${namePrefix}-dlq'
  location: location
  tags: union(tags, { 'azd-service-name': 'dlq-review' })
  identity: {
    type: 'SystemAssigned, UserAssigned'
    userAssignedIdentities: {
      '${registryIdentityId}': {}
    }
  }
  properties: {
    managedEnvironmentId: managedEnvironmentId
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
      secrets: authConfigured ? [{ name: 'dlq-auth-secret', value: authClientSecret }] : []
    }
    template: {
      containers: [
        {
          name: 'dlq-review'
          image: 'mcr.microsoft.com/azuredocs/containerapps-helloworld:latest'
          resources: { cpu: json('0.5'), memory: '1Gi' }
          env: [
            { name: 'PORT', value: '8080' }
            { name: 'DLQ_MODE', value: 'azure' }
            { name: 'SERVICEBUS_NAMESPACE', value: '${serviceBus.name}.servicebus.windows.net' }
            { name: 'SERVICEBUS_QUEUE', value: queue.name }
            { name: 'COSMOS_ENDPOINT', value: cosmos.properties.documentEndpoint }
            { name: 'COSMOS_DATABASE', value: database.name }
            { name: 'COSMOS_ANALYSIS_CONTAINER', value: analyses.name }
            { name: 'COSMOS_RELEASE_CONTAINER', value: releases.name }
            { name: 'AZURE_TENANT_ID', value: tenant().tenantId }
            { name: 'DLQ_AUTH_CLIENT_ID', value: authClientId }
            { name: 'DLQ_PLATFORM_AUTH', value: authEnabled ? 'true' : 'false' }
            { name: 'DLQ_OPERATOR_OBJECT_IDS', value: operatorObjectIds }
            { name: 'DLQ_RELEASE_ENABLED', value: authEnabled && releaseEnabled ? 'true' : 'false' }
            { name: 'DLQ_DEMO_READ_ONLY', value: demoReadOnly ? 'true' : 'false' }
          ]
          probes: [
            {
              type: 'Liveness'
              httpGet: { path: '/health/live', port: 8080, scheme: 'HTTP' }
              initialDelaySeconds: 10
              periodSeconds: 20
            }
            {
              type: 'Readiness'
              httpGet: { path: '/health/ready', port: 8080, scheme: 'HTTP' }
              initialDelaySeconds: 15
              periodSeconds: 30
              timeoutSeconds: 15
              failureThreshold: 5
            }
          ]
        }
      ]
      // Per-process CSRF tokens: a restart invalidates old forms safely.
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
}

resource authentication 'Microsoft.App/containerApps/authConfigs@2025-01-01' = {
  parent: app
  name: 'current'
  properties: {
    platform: { enabled: authEnabled }
    globalValidation: {
      unauthenticatedClientAction: 'RedirectToLoginPage'
      redirectToProvider: 'azureActiveDirectory'
      excludedPaths: ['/health/live', '/health/ready']
    }
    httpSettings: { requireHttps: true }
    identityProviders: authConfigured ? {
      azureActiveDirectory: {
        enabled: true
        registration: {
          clientId: authClientId
          clientSecretSettingName: 'dlq-auth-secret'
          openIdIssuer: uri(environment().authentication.loginEndpoint, '${tenant().tenantId}/v2.0')
        }
        validation: {
          allowedAudiences: [authClientId]
          defaultAuthorizationPolicy: {
            allowedPrincipals: { identities: operatorIds }
          }
        }
      }
    } : {}
  }
}

module dataRoles 'dlq-roles.bicep' = {
  name: 'dlq-review-data-roles'
  params: {
    serviceBusName: serviceBus.name
    queueName: queue.name
    cosmosName: cosmos.name
    databaseName: database.name
    analysisContainerName: analyses.name
    releaseContainerName: releases.name
    principalId: app.identity.principalId
  }
}

output url string = 'https://${app.properties.configuration.ingress.fqdn}'
output appName string = app.name
output principalId string = app.identity.principalId
output namespace string = '${serviceBus.name}.servicebus.windows.net'
output queueName string = queue.name
output queueResourceId string = queue.id
output cosmosEndpoint string = cosmos.properties.documentEndpoint
output cosmosAccountName string = cosmos.name
output cosmosDatabase string = database.name
output analysisContainer string = analyses.name
output releaseContainer string = releases.name
