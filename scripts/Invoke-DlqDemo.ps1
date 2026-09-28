#requires -Version 7.0
[CmdletBinding(SupportsShouldProcess, ConfirmImpact = 'Medium')]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Setup', 'Load', 'Status', 'Reset')]
    [string]$Action,
    [ValidatePattern('^[0-9a-fA-F-]{36}$')]
    [string]$SubscriptionId = 'a0e67a43-8bb9-4ba4-8884-2232c86e1c57',
    [string]$ResourceGroupName = 'rg-saug-sre-agent-se',
    [string]$ReviewAppName = 'sre-saug-sre-age-kebnnk-dlq',
    [string]$BatchFile,
    [ValidateRange(1, 10)]
    [int]$Count = 5,
    [switch]$ConfirmIdle,
    [switch]$ConfirmReset
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$jobName = "$ReviewAppName-ops"
$mcpName = "$ReviewAppName-mcp"
if ($jobName.Length -ge 32) { throw 'The derived Container Apps Job name must be less than 32 characters.' }
if ($Action -in @('Load', 'Reset') -and !$ConfirmIdle -and !$WhatIfPreference) {
    throw 'Stop SRE investigations/schedules and other queue producers/consumers, then pass -ConfirmIdle.'
}
if ($Action -eq 'Reset' -and !$ConfirmReset -and !$WhatIfPreference) {
    throw 'Reset completes only batch-owned messages, deletes their analyses and restarts MCP. Pass -ConfirmReset to approve.'
}
if ($Action -in @('Status', 'Reset') -and !$BatchFile) { throw 'Status and Reset require the saved -BatchFile.' }
if ($Action -ne 'Load' -and $PSBoundParameters.ContainsKey('Count')) { throw '-Count is only accepted for Load; other actions use the manifest count.' }
if (!$PSCmdlet.ShouldProcess("$SubscriptionId/$ResourceGroupName/$jobName", "$Action the operator-only DLQ demo")) { return }

function Invoke-AzJson {
    param([string[]]$Arguments)
    $raw = & az @Arguments --subscription $SubscriptionId --only-show-errors --output json
    if ($LASTEXITCODE -ne 0) { throw "Azure CLI failed ($LASTEXITCODE): az $($Arguments[0..([Math]::Min(2, $Arguments.Length - 1))] -join ' ')." }
    if ($raw) { return ($raw -join "`n") | ConvertFrom-Json -Depth 100 }
}

function Save-Manifest {
    $text = $script:manifest | ConvertTo-Json -Depth 20
    [IO.File]::WriteAllText("$script:manifestPath.pending", $text)
    Move-Item -LiteralPath "$script:manifestPath.pending" -Destination $script:manifestPath -Force
}

function Read-Settings {
    param($Container)
    $values = @{}
    foreach ($entry in $Container.env) {
        if ($entry.PSObject.Properties.Name -contains 'value') { $values[$entry.name] = $entry.value }
    }
    return $values
}

Get-Command az -ErrorAction Stop | Out-Null
$azureDir = Join-Path $root '.azure'
if (!(Test-Path -LiteralPath $azureDir)) { throw 'Select the existing azd environment first; the repository .azure directory is missing.' }
$lockPath = Join-Path $azureDir 'dlq-demo-operator.lock'
try {
    $lock = [IO.File]::Open($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
} catch [IO.IOException] {
    throw "Another invocation may be running. Inspect $lockPath and Azure job executions before removing a stale lock."
}
$originalVersionCheck = $env:AZURE_BICEP_CHECK_VERSION
$manifest = $null
$manifestPath = $null
$manifestWritable = $false
try {
    $env:AZURE_BICEP_CHECK_VERSION = 'false'
    $app = Invoke-AzJson @('containerapp', 'show', '-g', $ResourceGroupName, '-n', $ReviewAppName)
    $settings = Read-Settings $app.properties.template.containers[0]
    foreach ($name in @('SERVICEBUS_NAMESPACE', 'SERVICEBUS_QUEUE', 'COSMOS_ENDPOINT', 'COSMOS_DATABASE', 'COSMOS_ANALYSIS_CONTAINER', 'COSMOS_RELEASE_CONTAINER')) {
        if (!$settings[$name]) { throw "The review app is missing $name." }
    }
    $bindings = [ordered]@{
        namespace = $settings.SERVICEBUS_NAMESPACE
        queue = $settings.SERVICEBUS_QUEUE
        cosmosEndpoint = $settings.COSMOS_ENDPOINT
        database = $settings.COSMOS_DATABASE
        analyses = $settings.COSMOS_ANALYSIS_CONTAINER
        releases = $settings.COSMOS_RELEASE_CONTAINER
    }
    $jobs = @(Invoke-AzJson @('containerapp', 'job', 'list', '-g', $ResourceGroupName))
    $existing = @($jobs | Where-Object name -EQ $jobName)
    if ($existing.Count) {
        $executions = @(Invoke-AzJson @('containerapp', 'job', 'execution', 'list', '-g', $ResourceGroupName, '-n', $jobName))
        if (@($executions | Where-Object { $_.properties.status -notin @('Succeeded', 'Failed', 'Stopped') }).Count) {
            throw 'The operator job has an active or unknown execution. Inspect it before starting another action.'
        }
    }
    if ($Action -eq 'Setup') {
        $registry = $app.properties.configuration.registries[0]
        if (!$registry.identity -or $registry.identity -eq 'system') { throw 'Setup expects the existing user-assigned ACR pull identity.' }
        $tag = 'demo-' + [DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
        $repository = 'govuk-sre-demo/dlq-demo'
        $parameters = @{
            jobName = @{ value = $jobName }
            location = @{ value = $app.location.Replace(' ', '').ToLowerInvariant() }
            managedEnvironmentId = @{ value = $app.properties.managedEnvironmentId }
            registryServer = @{ value = $registry.server }
            registryIdentityId = @{ value = $registry.identity }
            image = @{ value = "$($registry.server)/${repository}:$tag" }
            serviceBusName = @{ value = $settings.SERVICEBUS_NAMESPACE.Split('.')[0] }
            queueName = @{ value = $settings.SERVICEBUS_QUEUE }
            cosmosName = @{ value = ([uri]$settings.COSMOS_ENDPOINT).Host.Split('.')[0] }
            databaseName = @{ value = $settings.COSMOS_DATABASE }
            analysisContainerName = @{ value = $settings.COSMOS_ANALYSIS_CONTAINER }
            releaseContainerName = @{ value = $settings.COSMOS_RELEASE_CONTAINER }
        }
        $parameterFile = Join-Path $azureDir 'dlq-demo-job.parameters.json'
        @{ '$schema' = 'https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#'; contentVersion = '1.0.0.0'; parameters = $parameters } |
            ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $parameterFile
        $template = Join-Path $root 'infra\dlq-demo-job.bicep'
        Invoke-AzJson @('deployment', 'group', 'validate', '-g', $ResourceGroupName, '--template-file', $template, '--parameters', $parameterFile) | Out-Null
        $preview = Invoke-AzJson @('deployment', 'group', 'what-if', '-g', $ResourceGroupName, '--template-file', $template, '--parameters', $parameterFile, '--no-pretty-print')
        if (@($preview.changes | Where-Object changeType -EQ 'Delete').Count) { throw 'Unexpected deletion in setup preview; deployment stopped.' }
        Write-Host 'Building the operator-only image and provisioning only the manual job and its scoped roles.'
        $build = Invoke-AzJson @('acr', 'build', '--registry', $registry.server.Split('.')[0], '--image', "${repository}:$tag",
            '--file', (Join-Path $root 'src\dlq-review\Dockerfile.demo'), '--no-logs', (Join-Path $root 'src\dlq-review'))
        if ($build.status -ne 'Succeeded') { throw 'The operator image build did not succeed.' }
        if ($build.outputImages[0].digest -cnotmatch '^sha256:[0-9a-f]{64}$') { throw 'The build did not return a valid immutable image digest.' }
        $parameters.image.value = "$($registry.server)/$repository@$($build.outputImages[0].digest)"
        @{ '$schema' = 'https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#'; contentVersion = '1.0.0.0'; parameters = $parameters } |
            ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $parameterFile
        $deployment = Invoke-AzJson @('deployment', 'group', 'create', '-g', $ResourceGroupName, '-n', "$jobName-setup",
            '--template-file', $template, '--parameters', $parameterFile)
        if ($deployment.properties.provisioningState -ne 'Succeeded') { throw 'Operator job deployment did not succeed.' }
        Write-Host 'Setup complete. No messages or analyses were changed. Allow a few minutes for new data roles to propagate.'
        return [pscustomobject]@{ Action = 'Setup'; JobName = $jobName; Status = 'Succeeded' }
    }
    if (!$existing.Count) { throw 'Run -Action Setup once to provision the operator-only job.' }
    $job = Invoke-AzJson @('containerapp', 'job', 'show', '-g', $ResourceGroupName, '-n', $jobName)
    $jobContainers = @($job.properties.template.containers | Where-Object name -CEQ 'dlq-demo')
    if ($jobContainers.Count -ne 1 -or $jobContainers[0].PSObject.Properties.Name -notcontains 'image' -or
        [string]::IsNullOrWhiteSpace($jobContainers[0].image)) {
        throw 'The deployed job must contain exactly one dlq-demo container with an image. Review the job configuration before starting it.'
    }
    $jobContainer = $jobContainers[0]
    $jobSettings = Read-Settings $jobContainer
    foreach ($name in @('SERVICEBUS_NAMESPACE', 'SERVICEBUS_QUEUE', 'COSMOS_ENDPOINT', 'COSMOS_DATABASE', 'COSMOS_ANALYSIS_CONTAINER', 'COSMOS_RELEASE_CONTAINER')) {
        if ($jobSettings[$name] -cne $settings[$name]) { throw "Job/review-app scope mismatch for $name. Run Setup after reviewing the target." }
    }
    if ($job.properties.configuration.triggerType -ne 'Manual' -or $job.properties.configuration.replicaRetryLimit -ne 0) {
        throw 'The demo job must be manual with automatic retries disabled.'
    }
    if ($Action -in @('Load', 'Reset') -and
        ($settings.DLQ_RELEASE_ENABLED -cne 'false' -or $settings.DLQ_DEMO_READ_ONLY -cne 'true')) {
        throw 'This script is restricted to the public read-only demo with live release disabled.'
    }
    $queue = Invoke-AzJson @('servicebus', 'queue', 'show', '-g', $ResourceGroupName,
        '--namespace-name', $settings.SERVICEBUS_NAMESPACE.Split('.')[0], '-n', $settings.SERVICEBUS_QUEUE)
    if ($queue.requiresSession -or $queue.countDetails.scheduledMessageCount -gt 0 -or
        ($queue.countDetails.activeMessageCount + $queue.countDetails.deadLetterMessageCount) -gt 50) {
        throw 'The script requires a non-session demo queue, no scheduled messages and at most 50 active/DLQ messages.'
    }
    if ($Action -eq 'Load') {
        if (($queue.countDetails.activeMessageCount + $queue.countDetails.deadLetterMessageCount) -ne 0) { throw 'Load requires an empty active queue and DLQ.' }
        $batchId = [guid]::NewGuid().ToString()
        if (!$BatchFile) {
            $batchDir = Join-Path $azureDir 'dlq-demo'
            New-Item -ItemType Directory -Path $batchDir -Force | Out-Null
            $BatchFile = Join-Path $batchDir "$batchId.json"
        }
        $manifestPath = [IO.Path]::GetFullPath($BatchFile)
        if (Test-Path -LiteralPath $manifestPath) { throw 'The batch manifest already exists. Do not overwrite recovery state; choose a new file.' }
        if (!(Test-Path -LiteralPath (Split-Path $manifestPath -Parent))) { throw 'The batch manifest parent directory must already exist.' }
        $manifest = [ordered]@{
            version = 1; batchId = $batchId; count = $Count
            subscriptionId = $SubscriptionId; resourceGroup = $ResourceGroupName
            reviewApp = $ReviewAppName; jobName = $jobName; bindings = $bindings
            createdAtUtc = [DateTime]::UtcNow.ToString('o'); phase = 'prepared'; execution = $null
        }
        $manifestWritable = $true
        Save-Manifest
        Write-Host "Recovery manifest saved before sending any messages: $manifestPath"
    } else {
        $manifestPath = [IO.Path]::GetFullPath($BatchFile)
        $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json -AsHashtable
        if ($manifest.version -ne 1 -or $manifest.batchId -cnotmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' -or
            ($manifest.count -isnot [long] -and $manifest.count -isnot [int]) -or $manifest.count -lt 1 -or $manifest.count -gt 10) {
            throw 'The batch manifest has an unsupported version, UUID or count.'
        }
        if ($manifest.subscriptionId -ne $SubscriptionId -or $manifest.resourceGroup -ne $ResourceGroupName -or
            $manifest.reviewApp -ne $ReviewAppName -or $manifest.jobName -ne $jobName) { throw 'Batch manifest Azure scope does not match this invocation.' }
        foreach ($key in $bindings.Keys) {
            if ($manifest.bindings[$key] -cne $bindings[$key]) { throw "Batch manifest scope mismatch for $key." }
        }
        $manifestWritable = $true
    }
    $manifest.phase = "$($Action.ToLowerInvariant())-starting"
    Save-Manifest
    $arguments = @($Action.ToLowerInvariant(), $manifest.batchId, [string]$manifest.count)
    if ($Action -in @('Load', 'Reset')) { $arguments += "CONFIRM_DEMO_$($Action.ToUpperInvariant())" }
    # Start overrides replace the whole template; JSON is accepted by the CLI's YAML parser.
    $jobContainer | Add-Member -NotePropertyName args -NotePropertyValue $arguments -Force
    $executionTemplatePath = [IO.Path]::GetTempFileName()
    try {
        [IO.File]::WriteAllText($executionTemplatePath, ($job.properties.template | ConvertTo-Json -Depth 100))
        $execution = Invoke-AzJson @('containerapp', 'job', 'start', '-g', $ResourceGroupName, '-n', $jobName,
            '--yaml', $executionTemplatePath)
    } finally {
        Remove-Item -LiteralPath $executionTemplatePath
    }
    $manifest.execution = $execution.name
    $manifest.phase = "$($Action.ToLowerInvariant())-running"
    Save-Manifest
    Write-Host "Execution: $($execution.name). Do not start another operation while it runs."
    $deadline = [DateTime]::UtcNow.AddMinutes(12)
    do {
        Start-Sleep -Seconds 5
        $run = Invoke-AzJson @('containerapp', 'job', 'execution', 'show', '-g', $ResourceGroupName, '-n', $jobName, '--job-execution-name', $execution.name)
        $status = $run.properties.status
    } while ($status -notin @('Succeeded', 'Failed', 'Stopped') -and [DateTime]::UtcNow -lt $deadline)
    $logs = & az containerapp job logs show --subscription $SubscriptionId -g $ResourceGroupName -n $jobName `
        --execution $execution.name --container dlq-demo --tail 50 --format text --only-show-errors
    if ($LASTEXITCODE -ne 0) { Write-Warning 'Live job logs are unavailable; inspect this execution in Log Analytics. Its execution status is still checked below.' }
    else { $logs | ForEach-Object { Write-Host $_ } }
    if ($status -ne 'Succeeded') { throw "Execution $($execution.name) ended as $status or timed out. Data may be partial; retain the manifest, inspect the execution and use Status/Reset, not Load." }
    if ($Action -eq 'Reset') {
        $mcp = Invoke-AzJson @('containerapp', 'show', '-g', $ResourceGroupName, '-n', $mcpName)
        Invoke-AzJson @('containerapp', 'revision', 'restart', '-g', $ResourceGroupName, '-n', $mcpName,
            '--revision', $mcp.properties.latestReadyRevisionName) | Out-Null
        Write-Host 'MCP revision restarted to discard cached observations. Reconnect/re-peek before the next investigation.'
    }
    $manifest.phase = "$($Action.ToLowerInvariant())-succeeded"
    Save-Manifest
    [pscustomobject]@{ Action = $Action; BatchId = $manifest.batchId; BatchFile = $manifestPath; Execution = $execution.name; Status = $status }
} catch {
    if ($manifestWritable) {
        $manifest.phase = "$($Action.ToLowerInvariant())-failed-or-partial"
        Save-Manifest
    }
    throw
} finally {
    $env:AZURE_BICEP_CHECK_VERSION = $originalVersionCheck
    $lock.Dispose()
    Remove-Item -LiteralPath $lockPath
}
