#requires -Version 7.0
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$temp = Join-Path ([IO.Path]::GetTempPath()) ("dlq-demo-script-test-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path (Join-Path $temp 'scripts'), (Join-Path $temp '.azure') | Out-Null
$scriptPath = Join-Path $temp 'scripts\Invoke-DlqDemo.ps1'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Invoke-DlqDemo.ps1') -Destination $scriptPath
$global:dlqDemoTestCalls = [Collections.Generic.List[string]]::new()
$global:dlqDemoTestJobExists = $false
$global:dlqDemoTestRunning = $false
$global:dlqDemoTestExecutionStatus = 'Succeeded'
$global:dlqDemoTestActiveCount = 0
$global:dlqDemoTestDeadCount = 0
$global:dlqDemoTestManifestAtStart = $false
$global:dlqDemoTestStartError = $false
$global:dlqDemoTestTemplates = [Collections.Generic.List[object]]::new()
$global:dlqDemoTestTemplateFiles = [Collections.Generic.List[string]]::new()
$global:dlqDemoTestBatchPath = Join-Path $temp '.azure\batch.json'
$global:dlqDemoTestSettings = @(
    @{ name = 'SERVICEBUS_NAMESPACE'; value = 'mock.servicebus.windows.net' }
    @{ name = 'SERVICEBUS_QUEUE'; value = 'biscuit-orders' }
    @{ name = 'COSMOS_ENDPOINT'; value = 'https://mock.documents.azure.com:443/' }
    @{ name = 'COSMOS_DATABASE'; value = 'dlq-review' }
    @{ name = 'COSMOS_ANALYSIS_CONTAINER'; value = 'analyses' }
    @{ name = 'COSMOS_RELEASE_CONTAINER'; value = 'releases' }
    @{ name = 'DLQ_RELEASE_ENABLED'; value = 'false' }
    @{ name = 'DLQ_DEMO_READ_ONLY'; value = 'true' }
)
$global:dlqDemoTestJobTemplate = @{
    containers = @(@{
        name = 'dlq-demo'
        image = "mock.azurecr.io/dlq-demo@sha256:$('a' * 64)"
        command = @('node', 'demo-runner.js')
        args = @('help')
        resources = @{ cpu = 0.5; memory = '1Gi' }
        env = $global:dlqDemoTestSettings + @(
            @{ name = 'DLQ_MODE'; value = 'azure' }
            @{ name = 'DLQ_DEMO_OPERATOR_JOB'; value = 'true' }
            @{ name = 'TEST_LITERAL'; value = '001 "quoted" value' }
            @{ name = 'TEST_REFERENCE'; secretRef = 'existing-secret-reference' }
        )
        volumeMounts = @(@{ volumeName = 'scratch'; mountPath = '/scratch' })
    })
    initContainers = @(@{ name = 'init'; image = 'mock.azurecr.io/init:existing'; command = @('true') })
    volumes = @(@{ name = 'scratch'; storageType = 'EmptyDir' })
}

function Assert-True($Condition, [string]$Message) {
    if (!$Condition) { throw $Message }
}
function Assert-Fails([scriptblock]$Operation, [string]$Pattern) {
    try { & $Operation | Out-Null }
    catch {
        if ($_.Exception.Message -notmatch $Pattern) { throw }
        return
    }
    throw "Expected failure: $Pattern"
}
function Start-Sleep { }
function az {
    $a = @($args)
    $command = $a -join ' '
    $global:dlqDemoTestCalls.Add($command)
    $global:LASTEXITCODE = 0
    if ($command -match '^containerapp job logs show') { return '{"event":"mock_job_log"}' }
    $result = switch -Regex ($command) {
        '^containerapp show.*-mcp' { @{ properties = @{ latestReadyRevisionName = 'mcp-revision' } }; break }
        '^containerapp show' {
            @{
                location = 'Sweden Central'
                properties = @{
                    managedEnvironmentId = '/subscriptions/test/resourceGroups/test/providers/Microsoft.App/managedEnvironments/existing'
                    template = @{ containers = @(@{ env = $global:dlqDemoTestSettings }) }
                    configuration = @{ registries = @(@{ server = 'mock.azurecr.io'; identity = '/existing/pull/identity' }) }
                }
            }; break
        }
        '^containerapp job list' {
            if ($global:dlqDemoTestJobExists) { ,@(@{ name = 'sre-saug-sre-age-kebnnk-dlq-ops' }) } else { ,@() }; break
        }
        '^containerapp job execution list' {
            if ($global:dlqDemoTestRunning) { ,@(@{ properties = @{ status = 'Running' } }) } else { ,@() }; break
        }
        '^containerapp job show' {
            @{ properties = @{
                template = $global:dlqDemoTestJobTemplate
                configuration = @{ triggerType = 'Manual'; replicaRetryLimit = 0 }
            } }; break
        }
        '^servicebus queue show' {
            @{ requiresSession = $false; countDetails = @{
                activeMessageCount = $global:dlqDemoTestActiveCount; deadLetterMessageCount = $global:dlqDemoTestDeadCount; scheduledMessageCount = 0
            } }; break
        }
        '^deployment group validate' { @{ properties = @{ provisioningState = 'Succeeded' } }; break }
        '^deployment group what-if' { @{ changes = @(@{ changeType = 'Create'; resourceId = 'operator-job' }) }; break }
        '^acr build' { @{ status = 'Succeeded'; outputImages = @(@{ digest = "sha256:$('a' * 64)" }) }; break }
        '^deployment group create' {
            $global:dlqDemoTestJobExists = $true
            @{ properties = @{ provisioningState = 'Succeeded' } }; break
        }
        '^containerapp job start' {
            $global:dlqDemoTestManifestAtStart = Test-Path -LiteralPath $global:dlqDemoTestBatchPath
            if ($a -notcontains '--yaml') {
                throw "(ContainerAppImageRequired) Argument overrides replace the container; use a complete execution template."
            }
            Assert-True ($a -notcontains '--args' -and $a -notcontains '--container-name') 'Do not mix template and partial container overrides.'
            $templatePath = $a[[Array]::IndexOf($a, '--yaml') + 1]
            $global:dlqDemoTestTemplateFiles.Add($templatePath)
            $template = Get-Content -LiteralPath $templatePath -Raw | ConvertFrom-Json -Depth 100
            $global:dlqDemoTestTemplates.Add($template)
            $container = $template.containers[0]
            Assert-True ($container.image -ceq $global:dlqDemoTestJobTemplate.containers[0].image) 'The execution must retain the deployed image.'
            Assert-True (($container.command -join ',') -ceq 'node,demo-runner.js') 'The execution must retain the command.'
            Assert-True ($container.resources.cpu -eq 0.5 -and $container.resources.memory -ceq '1Gi') 'The execution must retain resources.'
            Assert-True (($container.env | ConvertTo-Json -Depth 20 -Compress) -ceq ($global:dlqDemoTestJobTemplate.containers[0].env | ConvertTo-Json -Depth 20 -Compress)) 'The execution must retain all environment values and secret references.'
            Assert-True ($template.initContainers[0].name -ceq 'init' -and $template.volumes[0].name -ceq 'scratch' -and $container.volumeMounts[0].volumeName -ceq 'scratch') 'The complete execution template must be preserved.'
            $savedBatch = Get-Content -LiteralPath $global:dlqDemoTestBatchPath -Raw | ConvertFrom-Json
            Assert-True ($container.args[1] -ceq $savedBatch.batchId -and $container.args[2] -ceq [string]$savedBatch.count) 'Execution arguments must identify the saved batch.'
            if ($container.args[0] -eq 'status') {
                Assert-True ($container.args.Count -eq 3) 'Status must not contain a mutation confirmation.'
            } else {
                Assert-True ($container.args.Count -eq 4 -and $container.args[3] -ceq "CONFIRM_DEMO_$($container.args[0].ToUpperInvariant())") 'Writes require the exact confirmation.'
            }
            if ($global:dlqDemoTestStartError) { $global:LASTEXITCODE = 1; return }
            if ($container.args[0] -eq 'load') { $global:dlqDemoTestDeadCount = 5 }
            if ($container.args[0] -eq 'reset') { $global:dlqDemoTestActiveCount = 0; $global:dlqDemoTestDeadCount = 0 }
            @{ name = 'demo-execution' }; break
        }
        '^containerapp job execution show' { @{ properties = @{ status = $global:dlqDemoTestExecutionStatus } }; break }
        '^containerapp revision restart' { @{ status = 'restarted' }; break }
        default { throw "Unexpected Azure CLI call in test: $command" }
    }
    ConvertTo-Json -InputObject $result -Depth 30 -Compress
}

try {
    & $scriptPath -Action Setup -WhatIf
    Assert-True ($global:dlqDemoTestCalls.Count -eq 0) 'WhatIf must not invoke Azure.'
    Assert-Fails { & $scriptPath -Action Load } 'ConfirmIdle'
    Assert-Fails { & $scriptPath -Action Reset -BatchFile $global:dlqDemoTestBatchPath -ConfirmIdle } 'ConfirmReset'
    Assert-True ($global:dlqDemoTestCalls.Count -eq 0) 'Missing confirmations must fail before Azure calls.'

    $setup = & $scriptPath -Action Setup
    Assert-True ($setup.Status -eq 'Succeeded') 'Setup failed.'
    $parameters = Get-Content (Join-Path $temp '.azure\dlq-demo-job.parameters.json') -Raw | ConvertFrom-Json
    Assert-True ($parameters.parameters.image.value -match '@sha256:') 'Setup must pin the image digest.'
    Assert-True ($parameters.parameters.jobName.value.Length -lt 32) 'Invalid Azure job name.'
    Assert-True ($global:dlqDemoTestCalls[1] -match 'job list') 'Setup must check for an existing job.'
    Assert-True (($global:dlqDemoTestCalls -join "`n") -match 'validate[\s\S]*what-if[\s\S]*acr build[\s\S]*deployment group create') 'Setup must validate and preview before building and deploying.'

    $batch = & $scriptPath -Action Load -Count 5 -BatchFile $global:dlqDemoTestBatchPath -ConfirmIdle
    Assert-True ($batch.Status -eq 'Succeeded') 'Load orchestration failed.'
    Assert-True $global:dlqDemoTestManifestAtStart 'Manifest must exist before starting a load.'
    Assert-True ($global:dlqDemoTestTemplates[-1].containers[0].args[3] -ceq 'CONFIRM_DEMO_LOAD') 'Load must pass the explicit job confirmation.'
    $saved = Get-Content $global:dlqDemoTestBatchPath -Raw | ConvertFrom-Json
    Assert-True ($saved.phase -eq 'load-succeeded' -and $saved.count -eq 5) 'Load manifest is wrong.'
    Assert-True (!(Test-Path (Join-Path $temp '.azure\dlq-demo-operator.lock'))) 'Local lock was not released.'
    Assert-True (!(Test-Path -LiteralPath $global:dlqDemoTestTemplateFiles[-1])) 'Successful start must remove the temporary execution template.'

    $null = & $scriptPath -Action Status -BatchFile $global:dlqDemoTestBatchPath
    $reset = & $scriptPath -Action Reset -BatchFile $global:dlqDemoTestBatchPath -ConfirmIdle -ConfirmReset
    Assert-True ($reset.Status -eq 'Succeeded') 'Reset orchestration failed.'
    Assert-True ($global:dlqDemoTestCalls | Where-Object { $_ -match '^containerapp revision restart' }) 'Reset must invalidate MCP observations.'

    $before = Get-Content $global:dlqDemoTestBatchPath -Raw
    Assert-Fails { & $scriptPath -Action Load -BatchFile $global:dlqDemoTestBatchPath -ConfirmIdle } 'manifest already exists'
    Assert-True ((Get-Content $global:dlqDemoTestBatchPath -Raw) -ceq $before) 'Load must never overwrite a manifest.'
    $global:dlqDemoTestActiveCount = 1
    Assert-Fails { & $scriptPath -Action Load -ConfirmIdle } 'empty active queue'
    $global:dlqDemoTestActiveCount = 51
    Assert-Fails { & $scriptPath -Action Reset -BatchFile $global:dlqDemoTestBatchPath -ConfirmIdle -ConfirmReset } 'at most 50'
    $global:dlqDemoTestActiveCount = 0
    $releaseSetting = $global:dlqDemoTestSettings | Where-Object name -EQ 'DLQ_RELEASE_ENABLED'
    $releaseSetting.value = 'true'
    Assert-Fails { & $scriptPath -Action Reset -BatchFile $global:dlqDemoTestBatchPath -ConfirmIdle -ConfirmReset } 'live release disabled'
    $releaseSetting.value = 'false'

    $restarts = @($global:dlqDemoTestCalls | Where-Object { $_ -match '^containerapp revision restart' }).Count
    $global:dlqDemoTestExecutionStatus = 'Failed'
    Assert-Fails { & $scriptPath -Action Reset -BatchFile $global:dlqDemoTestBatchPath -ConfirmIdle -ConfirmReset } 'ended as Failed'
    $failed = Get-Content $global:dlqDemoTestBatchPath -Raw | ConvertFrom-Json
    Assert-True ($failed.phase -eq 'reset-failed-or-partial' -and $failed.execution -eq 'demo-execution') 'Job failure must preserve recovery state.'
    Assert-True (@($global:dlqDemoTestCalls | Where-Object { $_ -match '^containerapp revision restart' }).Count -eq $restarts) 'Failed reset must not claim completion or restart MCP.'
    $global:dlqDemoTestExecutionStatus = 'Succeeded'
    $global:dlqDemoTestStartError = $true
    Assert-Fails { & $scriptPath -Action Status -BatchFile $global:dlqDemoTestBatchPath } 'Azure CLI failed'
    Assert-True (!(Test-Path -LiteralPath $global:dlqDemoTestTemplateFiles[-1])) 'Failed start must remove the temporary execution template.'
    Assert-True (!(Test-Path (Join-Path $temp '.azure\dlq-demo-operator.lock'))) 'Failed start must release the local lock.'
    $global:dlqDemoTestStartError = $false
    $deployedImage = $global:dlqDemoTestJobTemplate.containers[0].image
    $global:dlqDemoTestJobTemplate.containers[0].image = ''
    $starts = $global:dlqDemoTestTemplates.Count
    Assert-Fails { & $scriptPath -Action Status -BatchFile $global:dlqDemoTestBatchPath } 'exactly one dlq-demo container with an image'
    Assert-True ($global:dlqDemoTestTemplates.Count -eq $starts) 'A missing deployed image must fail before start.'
    $global:dlqDemoTestJobTemplate.containers[0].image = $deployedImage
    $global:dlqDemoTestJobTemplate.containers[0].name = 'unexpected-container'
    Assert-Fails { & $scriptPath -Action Status -BatchFile $global:dlqDemoTestBatchPath } 'exactly one dlq-demo container with an image'
    Assert-True ($global:dlqDemoTestTemplates.Count -eq $starts) 'The named container must be validated before start.'
    $global:dlqDemoTestJobTemplate.containers[0].name = 'dlq-demo'
    $global:dlqDemoTestRunning = $true
    Assert-Fails { & $scriptPath -Action Status -BatchFile $global:dlqDemoTestBatchPath } 'active or unknown execution'
    $global:dlqDemoTestRunning = $false
    $manifest = Get-Content $global:dlqDemoTestBatchPath -Raw | ConvertFrom-Json -AsHashtable
    $manifest.subscriptionId = '00000000-0000-0000-0000-000000000000'
    $manifest | ConvertTo-Json -Depth 20 | Set-Content $global:dlqDemoTestBatchPath
    $before = Get-Content $global:dlqDemoTestBatchPath -Raw
    Assert-Fails { & $scriptPath -Action Reset -BatchFile $global:dlqDemoTestBatchPath -ConfirmIdle -ConfirmReset } 'scope does not match'
    Assert-True ((Get-Content $global:dlqDemoTestBatchPath -Raw) -ceq $before) 'Invalid manifests must not be rewritten.'

    Assert-True (@($global:dlqDemoTestCalls | Where-Object { $_ -notmatch '--subscription a0e67a43-8bb9-4ba4-8884-2232c86e1c57' }).Count -eq 0) 'Every Azure call must carry the explicit subscription.'
    Assert-True (($global:dlqDemoTestJobTemplate.containers[0].args -join ',') -ceq 'help') 'Starting executions must not change the deployed default arguments.'
    'PASS: PowerShell Setup/Load/Status/Reset, complete execution templates, cleanup, confirmations, manifests, failure recovery, guards and MCP restart.'
} finally {
    Remove-Item Function:\az
    Remove-Item Function:\Start-Sleep
    Remove-Variable -Name dlqDemoTestCalls,dlqDemoTestJobExists,dlqDemoTestRunning,dlqDemoTestExecutionStatus,dlqDemoTestActiveCount,dlqDemoTestDeadCount,dlqDemoTestManifestAtStart,dlqDemoTestBatchPath,dlqDemoTestSettings -Scope Global
    Remove-Variable -Name dlqDemoTestStartError,dlqDemoTestTemplates,dlqDemoTestTemplateFiles,dlqDemoTestJobTemplate -Scope Global
    Remove-Item -LiteralPath $temp -Recurse -Force
}
