# Service Bus dead-letter review prototype

This adds a separate GOV.UK Frontend/Nunjucks Container App to the existing
`azd` deployment. It reads structured analysis from Cosmos DB and lets an
authorised human approve a return to the original Service Bus queue.
**No Azure SRE Agent resource, sub-agent, connector, response plan or schedule
is created or modified.** The specialist's
[instruction source](../.github/agents/servicebus-dlq-analyst.agent.md) is ready
for a later, separately configured integration.
For the exact portal settings, connector implementation requirements, optional
skill and onboarding checks, see [Set up the DLQ specialist](dlq-sre-agent-setup.md).

## Architecture and permissions

```mermaid
flowchart LR
  Q[Service Bus queue] -->|Failed delivery or expiry| D[Dead-letter subqueue]
  A[Manually configured SRE Agent specialist] -->|Authenticated MCP| M[Separate DLQ MCP Container App]
  D -->|Bounded peek only| M
  M -->|Validated create-only JSON| C[(Cosmos: analyses)]
  C -->|Read| W[GOV.UK DLQ review Container App]
  H[Authorised human using Entra sign-in] -->|Review, reason and confirmation| W
  W -->|Conditional claim and audit| R[(Cosmos: releases)]
  W -->|Peek-lock and verify original| D
  W -->|Send copy, then complete original| Q
```

| Resource / principal | Configuration |
| --- | --- |
| Service Bus | Standard namespace; `biscuit-orders` queue; non-session, non-partitioned; 10 delivery attempts; expiry dead-lettering; 14-day default TTL; seven-day duplicate detection; TLS 1.2; SAS/local authentication disabled |
| Cosmos DB | Serverless NoSQL account; `dlq-review` database; `analyses` and `releases` containers, both partitioned by `/queueId`; local/key authentication disabled |
| Review app system-assigned identity | Service Bus Data Receiver and Data Sender on **only the queue**; Cosmos Data Reader on **only analyses**; Cosmos Data Contributor on **only releases** |
| Existing user-assigned app identity | Reused for ACR image pull only; it receives no new Service Bus or Cosmos access |
| MCP Container App system-assigned identity | Separate `sre-saug-sre-age-kebnnk-dlq-mcp`; queue-scoped Receiver and a custom metadata-read/item-create role on `analyses` only. No sender or release-container access; see the [setup guide](dlq-sre-agent-setup.md#dedicated-mcp-identity-not-the-sre-identity) |
| Existing SRE identity | No direct DLQ data grants added. Its earlier grant request was superseded by the separately hosted MCP design |
| Human operator | Single-tenant Entra sign-in and explicit user object-ID allowlist. User credentials are not used for Service Bus or Cosmos operations |

The app constructs `ManagedIdentityCredential()` **without a client ID**
inside Container Apps. Azure SDK calls therefore use its system-assigned
identity even though a user-assigned identity is also present for image pull.
The optional Entra client secret is for browser sign-in only, not Azure
resource access.

Service Bus uses an Entra-protected public endpoint for this cost-conscious
demo. Cosmos public access is disabled, with a private endpoint in the existing
`private-endpoints` subnet and a VNet-linked `privatelink.documents.azure.com`
zone. This respects the target tenant's inherited policy. PostgreSQL's existing
private networking is unchanged. Private Service Bus networking would require
a Premium namespace and a separate network/DNS design. Validate networking,
retention, availability and cost requirements before using customer data.

## Run the local mock-up

From the repository root, with Node.js 22 or later:

```powershell
npm --prefix .\src\dlq-review ci
$env:DLQ_MODE = 'mock'
$env:PORT = '8082'
node .\src\dlq-review\server.js
```

Open `http://127.0.0.1:8082`. Review the synthetic biscuit-order analysis,
enter a reason and confirm the prerequisites to **Simulate release**.
Mock mode binds only to loopback, has no Azure clients or Azure writes, labels
every page as a simulation, and resets on restart. It is refused when
`CONTAINER_APP_NAME` is present. There is no fallback to mock when Azure fails.

The UI uses GOV.UK Frontend components, accessible form labels/error summaries,
skip links, autoescaped narrative fields and a keyboard-scrollable table.
It is explicitly branded as a prototype, not an official government service.
An accessibility conformance claim still requires a full manual audit.

## Provision and deploy

### Existing Sweden Central deployment

The DLQ workload was deployed on 28 September 2026 to `rg-saug-sre-agent-se`
using the isolated Bicep module in incremental mode, then an ACR remote build
and a targeted Container App image update. This left existing frontend/backend
images and revisions unchanged.

- App: `sre-saug-sre-age-kebnnk-dlq`
- Service Bus: `sre-saug-sre-age-kebnnk-messages`, queue `biscuit-orders`
- Cosmos: `sre-saug-sre-age-kebnnk-cosmos`, database `dlq-review`
- URL: <https://sre-saug-sre-age-kebnnk-dlq.politemushroom-8b0c3413.swedencentral.azurecontainerapps.io>
- Separate authenticated MCP app: `sre-saug-sre-age-kebnnk-dlq-mcp`
- MCP endpoint: <https://sre-saug-sre-age-kebnnk-dlq-mcp.politemushroom-8b0c3413.swedencentral.azurecontainerapps.io/mcp>

The MCP app was deployed separately on the same date with its own narrow
data permissions. It exposes only evidence peek and create-only publication,
not seeding or release. Follow [connector onboarding and credential retrieval](dlq-sre-agent-setup.md#3-add-the-mcp-connector-in-the-portal).
The agent/connector are not registered automatically. While the UI is public,
the publisher permits only controlled synthetic metadata-only advice.

Health endpoints are live. Entra operator sign-in was configured on
28 September 2026, but admin consent blocked interactive access. The deployment
owner requested temporary public read-only access instead; the configuration
below preserves the registration for later use. No messages were seeded or
released and no Azure SRE Agent configuration was changed.
The Cosmos private endpoint respects inherited tenant policy; Service Bus
uses the `-messages` suffix because Azure reserves `-sb`.

### Temporary public read-only demo

`DLQ_DEMO_READ_ONLY=true` explicitly allows anonymous GET/HEAD access to the
review pages. The normal default is `false`, retaining the fail-closed
authentication behaviour. It is an Azure-mode option, not a fallback to the
local mock store: the app still reads saved analyses from Cosmos using its
system-assigned identity.

**Anyone with the URL can view saved analyses. Use only synthetic, non-sensitive
data while this mode is enabled.** Message identifiers, queue details, advice
and evidence are visible. Operator IDs and audit reasons are hidden, but that
is not a general anonymisation mechanism. Restore authentication before
publishing any customer or operationally sensitive data.

In this mode the UI has a public-demo banner, no sign-in links, no release
form and no CSRF token. Non-read requests are rejected, and the release
service independently rejects every release, even if
`DLQ_RELEASE_ENABLED=true` is accidentally supplied. Keep that flag `false`.
No authenticated identity is invented for anonymous visitors.

IaC parameters are `dlqDemoReadOnly` in `main.bicep` and `demoReadOnly` in the
isolated module; `main.parameters.json` binds `DLQ_DEMO_READ_ONLY`.
The template disables platform authentication when this option is on.
For the existing deployment, update only the DLQ app: deploy a compatible
image with `DLQ_DEMO_READ_ONLY=true`, `DLQ_PLATFORM_AUTH=false` and
`DLQ_RELEASE_ENABLED=false`, wait for readiness, then disable Easy Auth.
Do not disable Easy Auth on an old image and expect anonymous access to work.

To restore sign-in safely:

1. Obtain admin consent for the registration's delegated `openid`, `profile`
   and `email` scopes; keep enterprise-app user assignment required. A
   permission labelled "Admin consent required: No" can still require admin
   approval because of assignment or tenant consent policy.
2. Re-enable the existing Easy Auth provider and verify unauthenticated
   requests are redirected/denied **before** changing the app flags.
3. Set `DLQ_DEMO_READ_ONLY=false`, `DLQ_PLATFORM_AUTH=true` and keep
   `DLQ_RELEASE_ENABLED=false`. Preserve the client ID, operator allowlist
   and unexpired encrypted secret. Persist the demo flag in the selected
   azd environment as well.
4. Confirm allowed-user sign-in, rejection of unassigned users and forged
   identity headers, and Cosmos readiness. Only separately approved work
   should enable real message release.

### Retained operator sign-in configuration

| Setting | Value |
| --- | --- |
| App registration | `saug-dlq-review-se` |
| Application/client ID | `4b79b0a0-3a02-4552-8c2c-6e6f5ed676d5` |
| Tenant | `c5c006e1-c85e-4b79-98ac-7c242849c34e` |
| Audience | This tenant only (`AzureADMyOrg`) |
| Web redirect URI | `https://sre-saug-sre-age-kebnnk-dlq.politemushroom-8b0c3413.swedencentral.azurecontainerapps.io/.auth/login/aad/callback` |
| Enterprise application | User assignment required; initial access assigned only to the signed-in deployment user |
| Easy Auth | Retained Microsoft provider; disabled during the public demo. Tenant-specific v2 issuer, matching client audience and explicit human object-ID allowlist |
| Credential | Encrypted Container Apps secret `dlq-auth-secret`; expires **27 December 2026** |
| Resource access | Still the app's system-assigned identity. The sign-in registration declares only delegated `openid`, `profile`, `email`; no Azure data access or Graph application permissions |

When restoring authentication, sign in with the assigned account in the demo tenant.
An account from another tenant, or an unassigned account, is not an operator.
The browser sign-in redirect has been verified; completing the user's
interactive sign-in/MFA and inspecting the signed-in page remain human checks.
The MCP publisher is invoked only through its authenticated tools; it does
not poll or seed the queue. No agent or schedule is automatically registered,
so an empty review list is expected until synthetic evidence is published.

To add an operator, assign the approved human to **Enterprise applications >
saug-dlq-review-se > Users and groups**, then add that user's object ID to both
the Easy Auth **allowed principals** and `DLQ_OPERATOR_OBJECT_IDS`. Persist
the matching `dlqOperatorObjectIds`/azd value for future provisioning. Do not
broaden either allowlist to all tenant users or add application identities.
Adding an operator does not enable replay.

Rotate the credential before its expiry: append a new app-registration
credential, securely replace `dlq-auth-secret`, verify a fresh sign-in, then
remove the old credential. Do not reset/delete all credentials first, paste
the value into chat, or commit it to source control.

Only non-secret client/operator settings were saved in the selected azd
environment. The credential was **not** saved in `.env` or a local parameter
file. For authenticated mode, a future full `azd provision`/`azd up` must supply
`DLQ_AUTH_CLIENT_SECRET` securely to the process, or the template intentionally
returns to its unconfigured, fail-closed state when the public-demo flag is off.
The corresponding isolated
module parameter is `authClientSecret`. Reuse the encrypted Container Apps
secret through an approved secret-handling process or your deployment secret
store. Review the deployment preview and preserve current app images; full
stack provisioning is not a shortcut for updating operator access.

### Full-stack provisioning

The main template now includes
[`dlq-review.bicep`](../infra/dlq-review.bicep) and
[`dlq-roles.bicep`](../infra/dlq-roles.bicep); `azure.yaml` builds the third
service as `dlq-review`. No existing frontend/backend route is replaced.

```powershell
azd up
```

This provisions billable Service Bus, Cosmos and a Container App replica in
the selected environment, as well as the existing stack. Review the target
environment and costs before running it. The initial placeholder image is
replaced by the application image during `azd deploy`.

Authentication defaults to **unconfigured and fail-closed**: review pages
return a configuration error and live release is off. The app's health
endpoints remain available. The explicitly enabled public read-only mode above
is the only exception. To enable authenticated browser review:

1. Create a **single-tenant** Entra application registration for this UI.
   Use `DLQ_REVIEW_URL` from the deployment outputs for its Web redirect URI:
   `<DLQ_REVIEW_URL>/.auth/login/aad/callback`. Enable ID-token issuance for
   Easy Auth's hybrid flow. Create a client secret with an appropriate expiry
   and store it through your approved secret-handling mechanism. Require user
   assignment on the enterprise application and assign only approved humans.
   Add Microsoft Graph delegated `openid`, `profile` and `email` permissions
   and obtain administrator consent. Assignment-required applications need
   admin consent even when the individual scopes do not normally require it.
2. Set `DLQ_AUTH_CLIENT_ID`, `DLQ_AUTH_CLIENT_SECRET`, and
   `DLQ_OPERATOR_OBJECT_IDS` (comma-separated **user object IDs**, not email
   addresses, group IDs, client IDs or service principals) in the selected
   azd environment. `main.parameters.json` binds them to secure/typed Bicep
   parameters. Keep secrets out of terminal history and source control; azd's
   local environment store is not a production secret vault.
3. Re-run provisioning/deployment. The Bicep template enables Container Apps
   authentication only when `DLQ_DEMO_READ_ONLY=false`.
   Easy Auth uses a tenant-specific issuer, audience and principal restrictions.
   Application code rechecks the provider, tenant and user allowlist from
   the platform's injected principal. Do not disable Easy Auth while setting
   `DLQ_PLATFORM_AUTH=true`, expose the app through a bypass proxy, or use
   header injection as a local authentication substitute.
4. Verify sign-in with an allowed human, denial for unauthorised users and
   requests with forged identity headers, Cosmos access, and the **disabled**
   release state. Configure the downstream consumer's replay/idempotency
   policy, then explicitly set `DLQ_RELEASE_ENABLED=true` and provision again
   to opt into live release. The flag alone is insufficient without auth.

The app has one replica so per-process CSRF tokens work without a shared
session store. Restart/revision changes invalidate outstanding forms; reload
them rather than retrying a POST. Scaling out requires shared CSRF/session
key management, although Cosmos conditional claims already protect against
concurrent release attempts across processes.

Important outputs: `DLQ_REVIEW_URL`, `DLQ_REVIEW_APP_NAME`,
`DLQ_REVIEW_PRINCIPAL_ID`, `SERVICEBUS_NAMESPACE`, `SERVICEBUS_QUEUE`,
`SERVICEBUS_QUEUE_RESOURCE_ID`, `COSMOS_ENDPOINT`, `COSMOS_ACCOUNT_NAME`,
`COSMOS_DATABASE`, `COSMOS_ANALYSIS_CONTAINER`, `COSMOS_RELEASE_CONTAINER`.
Role assignment propagation can delay readiness after deployment.

## Exact JSON contract and publication

The authoritative machine-readable contract is
[`src/dlq-review/analysis.schema.json`](../src/dlq-review/analysis.schema.json).
Generate a complete, schema-valid synthetic example:

```powershell
node .\src\dlq-review\tools.js sample
```

One document represents one original DLQ message. Its identity is:

```text
queueId = <namespace FQDN>/<queue name>
id = lowercase SHA-256(UTF-8(queueId + newline + sequenceNumber))
```

The queue namespace, queue, sequence number, original message ID, enqueue
timestamp and SHA-256 of the raw supported body are captured by the peek
tool. Sequence numbers stay strings to avoid 64-bit rounding. The schema also
requires UTC analysis/expiry times, evidence, classification, confidence,
recommendation, prerequisites, run identity and `requiresHumanApproval=true`.
Raw message bodies are neither stored in Cosmos nor displayed by the app.
Free-text fields and source identifiers must be approved/redacted before
publication; JSON validation is not a PII detector.

For an approved local diagnostic identity, set `DLQ_MODE=azure` and the
Service Bus/Cosmos variables above to the **selected deployment outputs**.
Local CLI tools must run from an approved network with private DNS/routing to
Cosmos; a normal internet-only workstation cannot publish or seed. They use
`DefaultAzureCredential`; sign in with the explicitly
authorised account and ensure no unintended environment credential takes
precedence. They do not grant roles on your behalf:

```powershell
$env:DLQ_MODE = 'azure'
# Set SERVICEBUS_NAMESPACE, SERVICEBUS_QUEUE, COSMOS_ENDPOINT,
# COSMOS_DATABASE, COSMOS_ANALYSIS_CONTAINER and COSMOS_RELEASE_CONTAINER.
node .\src\dlq-review\tools.js peek
node .\src\dlq-review\tools.js publish C:\approved-artifacts\analysis.json
```

`peek` returns at most 50 messages and never locks/settles them. `publish`
validates schema and bound scope, then **creates**, never upserts, an analysis.
A second create conflicts. The web app has no unauthenticated ingestion API.
The separate MCP server binds publication to session-scoped peek evidence
and enforces the synthetic metadata-only publication policy. Its image
does not contain this operator CLI or replay implementation. Use the hosted
endpoint and authentication instructions in the [setup guide](dlq-sre-agent-setup.md).

The legacy all-in-one seed below is **not the SRE Agent end-to-end test**:
it publishes its own analysis. For load, agent analysis and batch-scoped
reset, use the [operator workflow](#load-analyse-and-reset-a-demo-batch).
The legacy command has no recovery manifest and cannot be cleaned by that
workflow. In an **empty, isolated, exclusively used demo queue**, an authorised
operator can create one synthetic message, deliberately
dead-letter it, and publish a matching synthetic analysis:

```powershell
node .\src\dlq-review\tools.js seed --confirm-demo-seed
```

This command **changes Service Bus and Cosmos** and needs queue sender/receiver
plus create access to `analyses`. It is never an agent tool and never runs
automatically during deployment. It refuses a non-empty queue/DLQ, but that
check is not a distributed lock: stop other producers/consumers first.
The seed data is labelled synthetic, not a claim of AI diagnosis. An
incomplete seed is reported as an error, not cleaned up by deleting messages.

## Load, analyse and reset a demo batch

[`scripts/Invoke-DlqDemo.ps1`](../scripts/Invoke-DlqDemo.ps1) provides `Setup`,
`Load`, `Status` and `Reset`. **Load creates no Cosmos documents**: only the
specialist's `PublishDlqAnalysis` calls populate the recommendations.
These scripts target the existing Sweden Central deployment. The operator
job was subsequently provisioned using Setup; no live batch was loaded or
removed as part of adding the scripts.

Use PowerShell 7 and an authenticated Azure CLI from the repository root.
Defaults explicitly target subscription
`a0e67a43-8bb9-4ba4-8884-2232c86e1c57`, resource group
`rg-saug-sre-agent-se` and review app `sre-saug-sre-age-kebnnk-dlq`.
They do not change your CLI's default subscription. The wrapper reads the
actual queue, Cosmos and network bindings from that app.

### One-time setup

```powershell
.\scripts\Invoke-DlqDemo.ps1 -Action Setup
```

Setup validates/previews the isolated Bicep, builds `Dockerfile.demo` in the
existing ACR and deploys manual job `sre-saug-sre-age-kebnnk-dlq-ops`, pinned to
the resulting image digest. It does not start a job or alter existing apps.
Its default command is harmless `help`, with no schedule, no automatic
execution retries, one replica and a ten-minute execution timeout.
Allow a few minutes for new data-role assignments to propagate.

Each Load/Status/Reset execution copies the deployed job template and changes
only the `dlq-demo` container's arguments. It retains the image, command,
resources, environment and secret references. The temporary execution
template is removed after the start request, including on failure; the
deployed job's default `help` arguments remain unchanged.

The job runs on the existing Container Apps network because Cosmos is
private; your workstation only needs Azure management-plane access. Its
new system identity receives queue Sender/Receiver, analysis read/query/delete
and audit read-only access. The existing pull identity is used only for ACR.
No permissions are added to the SRE Agent, MCP host or review app.
The operator needs management permissions to build ACR images, deploy jobs,
assign queue roles and create/assign Cosmos SQL data roles. Subsequent actions
need job start/read/log access and app/queue reads; Reset also needs permission
to restart the MCP revision. Never attach this job or wrapper to the analyst.

`-WhatIf` displays the selected action without Azure calls or local writes.
It is a PowerShell dry run, not an ARM preview; actual Setup performs that
preview before building/deploying.

### Load, ask the specialist, then view

Pause SRE investigations/schedules and other producers/consumers first.
Keep the review app in public read-only mode with release disabled. Load
requires an empty active queue and DLQ, no scheduled messages and a
non-session queue. `-ConfirmIdle` acknowledges exclusive, quiet demo use.

```powershell
$batch = .\scripts\Invoke-DlqDemo.ps1 -Action Load -Count 5 -ConfirmIdle
$batch.BatchFile
```

Count is 1-10. Each run gets a new UUID batch and deterministic synthetic
`demo-<UUID>` message IDs, JSON bodies and ownership properties. The job
sends them, explicitly dead-letters them with `DemoDependencyUnavailable`,
and checks the batch is visible in the DLQ. A new batch avoids the queue's
seven-day duplicate-detection window.

Now run this in the `dlq-analyst` playground:

> Review the configured demo DLQ. Use PeekDlqEvidence once, then
> PublishDlqAnalysis once for each returned message. Preserve the exact
> observed source and ID. Follow the returned publicationPolicy, including
> its fixed text, unknown classification, review recommendation, confidence
> cap and expiry. Use one new run UUID. Report only acknowledged published
> IDs and messagesReleased: 0. Do not release messages or retry a failed
> publication blindly.

The current public-demo policy deliberately shows **metadata-only review
recommendations**, not unrestricted root-cause analysis or retry advice.
Use the same MCP session and finish publication within the ten-minute
observation lifetime. Do not repeat the investigation merely to refresh the
page: analyses are create-only, so duplicate publication conflicts.

Open [the DLQ review app](https://sre-saug-sre-age-kebnnk-dlq.politemushroom-8b0c3413.swedencentral.azurecontainerapps.io)
and refresh the messages page. This mode has no release controls.

```powershell
.\scripts\Invoke-DlqDemo.ps1 -Action Status -BatchFile $batch.BatchFile
```

The job logs a `dlq_demo_result` JSON object with batch `active`, `deadLetter`
and `analyses` counts. For five successful publications, expect 0, 5 and 5.
The wrapper prints available job logs and returns the execution ID/status.
Completed replica logs may be unavailable; use that execution in Container
Apps/Log Analytics rather than treating absent logs as absent data.

### Reset and recovery

Pause the analyst/schedules again before resetting:

```powershell
.\scripts\Invoke-DlqDemo.ps1 -Action Reset -BatchFile $batch.BatchFile `
    -ConfirmIdle -ConfirmReset
```

Reset verifies batch IDs, body hashes and ownership properties, completes
only matching messages from the active queue/DLQ, and conditionally deletes
only matching analyses using their ETags. **It is not a queue purge and
never deletes release audits.** A release audit for any discovered batch
message/analysis blocks cleanup and requires separate reconciliation.
Unrelated records are retained. After successful cleanup, the wrapper
restarts the MCP revision to invalidate cached observations; reconnect the
agent and re-peek before the next run. Refresh the UI to see the batch gone.
No namespace, queue, database or container is deleted/recreated.

A nonsecret recovery manifest is saved **before the first send** under
`.azure\dlq-demo\<batch UUID>.json`. You can supply a new `-BatchFile` on Load
to choose another existing directory. Retain it until reset succeeds.
If the shell closes or an execution fails:

```powershell
$batchFile = 'C:\path\to\saved-batch.json'
.\scripts\Invoke-DlqDemo.ps1 -Action Status -BatchFile $batchFile
.\scripts\Invoke-DlqDemo.ps1 -Action Reset -BatchFile $batchFile `
    -ConfirmIdle -ConfirmReset
```

Do not rerun Load after an uncertain send. Inspect the recorded Azure
execution, wait for it to finish, then use the same manifest for recovery.
Repeating Reset can remove remaining batch data after a partial failure;
there is no cross-service rollback. If cleanup succeeded but the MCP restart
failed, resolve the restart permission/error and repeat Reset.

If an older script reports `ContainerAppImageRequired` during job start,
use the corrected wrapper; passing only `--container-name` and `--args`
does not preserve the image or other container settings. No Setup/rebuild is
needed for this wrapper fix. Before retrying Load, confirm in the job's
execution history that no execution started and use Status with the saved
manifest to confirm the batch is absent. If that is confirmed, a new Load is
safe; otherwise retain the manifest and follow the partial-run recovery above.

If an older operator image fails Reset with `Audit lookup returned no document
without an explicit not-found response`, rebuild it with `-Action Setup`
after taking the updated source. The Cosmos SDK can return a missing item as
an `ItemResponse` with `statusCode: 404` rather than throwing. The corrected
audit guard accepts either explicit 404 form, but still blocks on existing
audits, permission errors and unexplained empty responses. Keep the same
batch manifest and retry Reset after updating the image; do not run Load.
The existing Sweden Central operator job was updated with this correction
on 28 September 2026; it does not need another Setup for this fix.

The local lock and active-job check reduce accidental overlap but are not a
distributed lock. Remove a stale `.azure\dlq-demo-operator.lock` only after
checking no script or Azure execution is running. Scans are bounded to 50
visible messages per queue and about 30 seconds of receiving; locked,
deferred or concurrently changing messages prevent a guaranteed inventory.
Unrelated messages can be briefly locked/abandoned, increasing their delivery
counts. Use a quiet, exclusive synthetic demo queue, never a customer backlog.
The saved manifest is checked against the current subscription, app and data
bindings and is not portable to another deployment.

## Release behaviour and failure handling

GET requests only read analysis/audit records. A POST requires authenticated
human identity, same-origin request, a ten-minute actor/message-bound CSRF
token, an explicit confirmation and a 10-to-500-character audit reason.
Only unexpired `retry` recommendations without a prior release record are
eligible. `review` and `do_not_retry` cannot be overridden through this UI.

The release path:

1. Re-read and validate the analysis. Atomically create a `releases` record
   using the message identity as ID and `/queueId` as partition key. A
   concurrent create conflicts; only one request can proceed.
2. Receive from the DLQ in **peek-lock** mode, never receive-and-delete.
   Search at most 50 messages over approximately 15 seconds. Keep unmatched
   messages locked during the search so they cannot be repeatedly selected;
   abandon them afterwards. Verify sequence, message ID, enqueue timestamp
   and exact body hash against the reviewed analysis. Renew the target lock.
3. Persist `sending`, then send an unchanged body and supported business
   properties to the **configured original queue**, with deterministic
   replacement ID `dlq-<analysis ID>`. Add original-ID/sequence provenance.
   Preserve timestamp-typed application properties. Do not copy dead-letter
   annotations, old delivery count, scheduling time or old TTL.
4. Persist `sent`, then complete the original DLQ message. Persist `released`
   only after completion succeeds. Every update uses Cosmos ETag concurrency.
   Capture human object ID, reason, run identity, timestamps and replacement ID.

**This is not an exactly-once or cross-service transaction.** The JavaScript
Service Bus SDK does not provide the transaction facility needed for atomic
resubmit-and-complete. A failed/uncertain send does not complete the original.
If the send succeeded but later steps failed, both copies may exist or the
replacement may already have been consumed. A Cosmos write can fail after
completion, leaving a stale audit. Seven-day duplicate detection reduces
duplicate sends with the replacement ID; it does not prevent business-level
duplicate processing or last forever. A consumer that only deduplicates the
original message ID must be changed/assessed before release is enabled.

Failures are logged without raw payloads/tokens and recorded as
`needs_reconciliation` where possible. Process termination or unavailable
Cosmos may leave `claimed`, `sending` or `sent` instead. **Every existing
release record blocks another automatic release**, including stale records.
The UI shows a warning, not a misleading success message.

An operator must reconcile the original DLQ identity, deterministic
replacement ID, downstream processing ledger and audit timestamps before any
further settlement. Absence from the active queue is not proof a send failed:
the consumer may already have processed it. If a copy is confirmed sent,
resolve the original and update the audit only under a separate approved
runbook. Never delete the release record to make the button reappear, blindly
retry after an ambiguous send, or complete a message solely because an AI
recommended it. Recovery automation is intentionally not included.

## Prototype boundaries and production work

- Azure public cloud; one non-session, non-partitioned queue; no topic
  subscriptions, transfer-DLQ, deferred-message or session workflows.
- Supports raw AMQP data bodies and string values; structured AMQP
  sequence/value bodies are rejected. This is not a general message editor.
  Release starts a fresh 14-day queue-default TTL; the human must validate
  any business expiry carried by the message.
- Bounded release scans are suitable for a small demo DLQ, not arbitrary
  random access to a large backlog. Peeked messages cannot be completed;
  receive-by-sequence APIs for **deferred** messages are not a shortcut for
  active DLQ messages. A missing target is reported as not found *within the
  scan*, not as already released. Scans briefly lock unrelated messages and
  can affect delivery counts when abandoned.
- Analyses are immutable/create-only. Reanalysis after expiry is a separate
  controlled operator workflow, not an overwrite by the agent. A production
  extension should version analyses, bind approvals to a specific version
  and retain a per-original-message release claim.
- There is no TTL on claims/audits; deleting them can enable another release.
  Define a retention/legal policy without dropping the durable deduplication
  boundary. Cosmos audit records are operational records, not tamper-proof
  compliance storage; privileged identities can modify them.
- Add a real consumer with a durable business idempotency ledger, an outbox/
  transactional replay design if required, private connectivity, throttling,
  customer-specific alerting and a reviewed customer-data policy for the
  authenticated MCP connector before production use. New DLQ-specific alerts are not added to the
  existing biscuit API's monitoring module.

## Validation and live acceptance

```powershell
npm --prefix .\src\dlq-review test
pwsh -NoProfile -File .\scripts\Test-DlqDemoScript.ps1
az bicep build --file .\infra\main.bicep --stdout > $null
az bicep build --file .\infra\dlq-demo-job.bicep --stdout > $null
```

Unit/HTTP tests exercise the schema, exact body/identity checks, bounded scan,
permission gates, escaped content, confirmation, CSRF, concurrent release,
and failures during send, completion and Cosmos audit updates. They do not
prove live Entra/RBAC propagation or broker semantics.
The operator tests use mocked Azure services/CLI and temporary manifests;
they never load or reset Azure data. They cover batch ownership, analysis-free
load, audit retention, conditional cleanup, partial-failure recovery and
PowerShell orchestration.

After deployment, use only the isolated seeded message to verify allowed
and denied sign-ins, disabled release, list/detail retrieval from Cosmos,
human approval, original removal, exactly one observed replacement with the
expected ID/body, audit persistence, and duplicate-click rejection. Confirm
unauthenticated requests and spoofed principal headers cannot reach release.
Do not use a customer queue for these checks. No live deployment, role grant
or replay is implied by local verification.

## References

- [Service Bus dead-letter queues](https://learn.microsoft.com/azure/service-bus-messaging/service-bus-dead-letter-queues)
- [Message browsing and peeking](https://learn.microsoft.com/azure/service-bus-messaging/message-browsing)
- [Duplicate detection and its time window](https://learn.microsoft.com/azure/service-bus-messaging/duplicate-detection)
- [Service Bus transactions](https://learn.microsoft.com/azure/service-bus-messaging/service-bus-transactions)
- [Container Apps authentication and trusted principal headers](https://learn.microsoft.com/azure/container-apps/authentication)
- [Microsoft Entra sign-in configuration](https://learn.microsoft.com/azure/container-apps/authentication-entra)
- [Cosmos DB NoSQL data-plane RBAC](https://learn.microsoft.com/azure/cosmos-db/nosql/how-to-connect-role-based-access-control)
- [GOV.UK Design System](https://design-system.service.gov.uk/)
