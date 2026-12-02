# Custom Skill Azure Function

This project hosts a reusable Azure AI Search Web API skill used to qualify confidence-scored text before it becomes searchable.

It also owns sensitive backend operations for the application: a timer-triggered purge job enforces the fixed 7-day soft-delete retention window, an HTTP-triggered purge function handles manual admin purge requests proxied through the frontend, and a function-key protected secret broker stores and retrieves tree secrets through Azure Key Vault.

Tree hybrid-search purge requires `AZURE_SEARCH_CHUNK_INDEX_NAME` (normally `tree-content-chunks`) in addition to the existing document index and admin key. Purge removes projected chunks by original source identity before deleting source-index documents and SQL rows; any failed chunk cleanup aborts purge for retry. Deploy this Function change together with the frontend's hybrid-search update and the recreated tree search resources described in [Search setup](../frontend/azure-search/README.md#hybrid-search-clean-rebuild). Temporary chat-upload indexing/cleanup is unchanged. No cloud recreation or billable embedding run is performed by deploying this code alone.

## Temporary chat upload cleanup

The temporary chat upload Search document has two deletion points. On successful processing, `processUploadWorker` marks the staging blob to skip indexing and deletes the document immediately after extraction and note generation, before marking the SQL upload as succeeded. As a fallback, the separate `chatUploadCleanup` timer runs daily at midnight UTC and deletes any remaining Search document for an expired upload along with its staging blob and SQL row. Uploads expire after 24 hours, but fallback deletion waits until the next cleanup run. A failed cleanup retains the SQL row for retry. Confirmed tree attachments live in permanent tree storage and are not deleted by this staging cleanup. It does not share retention settings or storage with `scheduledPurge`. Configure `CHAT_UPLOAD_STORAGE_CONNECTION_STRING`, `CHAT_UPLOAD_CONTAINER_NAME`, `CHAT_UPLOAD_SEARCH_INDEX_NAME`, `CHAT_UPLOAD_SEARCH_INDEXER_NAME`, `AZURE_SEARCH_ENDPOINT`, `AZURE_SEARCH_ADMIN_KEY`, `AZURE_AI_PROJECT_ENDPOINT`, and `AZURE_AI_MODEL_DEPLOYMENT_NAME`; provision the private container, index, indexer, and SQL table described in `frontend/azure-search/README.md` before deploying. Apply `frontend/azure-sql/chat-uploads-save-kind.sql` to existing databases before deploying either the updated worker or frontend; it does not guess classifications for older completed rows. The `processUploadWorker` reads job IDs from `chat-upload-jobs` in the separate staging storage account, extracts text through Search, classifies complete non-image text of at most 4,000 characters as verbatim note content, and classifies images, longer or unreadable files as attachments. It stores classification and short extracted text separately from the placement note and caption after deleting the temporary Search document. Configure the same `CHAT_UPLOAD_STORAGE_CONNECTION_STRING` on the frontend and Function App; the queue trigger requires this setting even if blob access also uses `CHAT_UPLOAD_STORAGE_ACCOUNT_URL`. Keep `AzureWebJobsStorage` pointed at the existing host/tree queue account.

## Tree Populate worker

The `tree-populate-jobs` Storage Queue trigger processes full-tree Populate jobs after the frontend returns a job ID. It uses the Function App's `AzureWebJobsStorage`; this must point to the same storage account as the frontend's `AZURE_STORAGE_CONNECTION_STRING`. The Function App may also need `AZURE_STORAGE_CONNECTION_STRING` (or `AZURE_STORAGE_ACCOUNT_URL`) for its separate Blob Storage operations. For local queue testing with Azurite, use `UseDevelopmentStorage=true` for `AzureWebJobsStorage` and the frontend's `AZURE_STORAGE_CONNECTION_STRING` (and start Azurite); setting the Function App's Blob connection to Azurite also sends its Blob operations to the emulator. The Function also needs the same SQL connection and `APPLICATION_IDENTIFIER` as the frontend, `AZURE_AI_PROJECT_ENDPOINT`, `AZURE_AI_MODEL_DEPLOYMENT_NAME`, and an identity authorized to invoke the Foundry model. Queue messages contain only the job ID; the description and status live in SQL.

Working hypothesis for overlapping Populate jobs on different trees: the Function App scaled out. In `host.json`, `batchSize: 1` and `newBatchThreshold: 0` limit this queue trigger to one concurrent message per host instance, not across the whole app. The observed maximum scale-out limit of 200 permits multiple instances but does not show how many actually ran; the instance-count metric was empty during investigation. If this distinction matters, confirm that the deployed host settings match and compare the jobs' invocation times and `cloud_RoleInstance` values in Application Insights.

For Foundry model calls in Azure, enable the Function App's system-assigned managed identity and grant that identity the **Foundry User** role (formerly **Azure AI User**) on the Foundry resource hosting the configured project and model. The worker's `DefaultAzureCredential` uses this identity when no service-principal credential trio (`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`) is configured on the Function App; do not copy the Static Web App's credentials to the Function App. Allow time for role assignments to propagate before testing Populate.

When `AZURE_AI_MODEL_DEPLOYMENT_NAME` is exactly `gpt-5.4`, upload-note and tree-population model calls explicitly use `reasoning.effort=medium`. Other deployment names receive no reasoning override. This requires deploying the updated Function code, not another application setting.

Apply the forward-only `frontend/azure-sql/tree-jobs.sql` migration before deploying the worker, then deploy/configure the Function App before enabling the updated frontend. Do not run that migration automatically against production. The Consumption plan's `functionTimeout` is configured to 10 minutes. Populate enforces a 9-minute invocation deadline, cancels model requests, and rolls back unfinished SQL insertion before marking the job failed with a timeout message. After one call extracts the root titles, Populate generates root branches in parallel, with at most four model calls in flight per job; a failed branch cancels the other in-flight branch calls. Concurrent jobs on scaled-out instances add up against the model deployment's tokens-per-minute quota. This leaves one minute for cleanup before the host timeout. Timed-out jobs are not retried automatically; the frontend stops polling once it observes the failed status. Other failures retain the existing queue retry policy. Jobs that cannot finish within that limit require a checkpointed design. The recovery timer fails abandoned Populate jobs after host crashes or other interrupted cleanup; retain job history only as long as needed for support and remove expired completed/failed records through the established retention process.

## Local setup

1. Install dependencies:
   `npm ci`
2. Copy `local.settings.json.example` to `local.settings.json`.
3. Set `CUSTOM_SKILL_CONFIDENCE_THRESHOLD` if you want a value other than `0.35`. Existing local or Azure app settings override this default.
4. Set the SQL, Blob Storage, Azure Search, Key Vault, and `APPLICATION_IDENTIFIER` values required by purge execution and secret brokering.
5. Optionally adjust `PURGE_JOB_SCHEDULE` if you do not want the default daily `16:00 UTC` run.
6. Start the function locally:
   `npm start`

The HTTP trigger route is:

`POST /api/custom-skill-processor`

The manual admin purge route exposed by the Function App is:

`POST /api/purge`

The tree secret broker route exposed by the Function App is:

`POST /api/tree-secrets`

Supported manual purge actions are:

- `purge-tree` for one soft-deleted tree
- `purge-all-trees` for all soft-deleted trees in the current `APPLICATION_IDENTIFIER` scope
- `purge-node` for one soft-deleted node subtree
- `purge-all-nodes` for all soft-deleted nodes in the current `APPLICATION_IDENTIFIER` scope
- `purge-attachment` for one soft-deleted attachment whose parent node and tree are still active

Supported secret broker actions are:

- `set-secret` to write or rotate a tree leaf secret in Azure Key Vault
- `get-secret` to retrieve an existing tree leaf secret after the frontend has already authorized the user

Purge results distinguish between blobs actually deleted by the current run and blobs that were already missing from storage:

- `softDeletedBlobCount` counts blobs for which the current purge run successfully issued the storage delete that moved the blob into storage soft-delete retention
- `alreadySoftDeletedBlobCount` counts blobs whose SQL attachment records were still eligible for purge but whose blobs were already non-active in storage when purge ran, typically because they had already been soft-deleted earlier

## Manual timer test

If you want to manually invoke the timer-triggered scheduled purge from the Azure portal or the Azure Functions admin API, trigger `scheduledPurge` with an empty JSON object as the request body:

```json
{}
```

Use the Function App master key for that manual timer invocation. A regular function key or host key is appropriate for the HTTP-triggered `POST /api/purge` function, but the timer-triggered `scheduledPurge` manual admin invocation uses the master key.

When the invocation is accepted, the admin API typically returns `202 Accepted`. Confirm the actual purge outcome in the Function logs by checking for the `Starting scheduled purge...` and `Scheduled purge completed.` messages.

## Application Insights queries

When you need to verify whether a manual purge request reached the Function App, start with a request query in Application Insights Logs:

```kusto
requests
| where url contains "/api/purge" or name == "purgeManager"
| project timestamp, name, url, resultCode, success, duration, operation_Id
| order by timestamp desc
```

To inspect the custom purge traces emitted by `purgeManager`, run:

```kusto
traces
| where message contains "purgeManager request"
| project timestamp, message, severityLevel, customDimensions
| order by timestamp desc
```

If you already have a specific invocation ID and want the host-level request row plus the related trace entries together, use:

```kusto
let invocationId = "84537675-4a21-4714-8247-15dd1755deee";
union requests, traces
| where operation_Id == invocationId or customDimensions.InvocationId == invocationId
| order by timestamp asc
```

For the timer-triggered `scheduledPurge`, the host lifecycle and the purge result are usually easiest to confirm with:

```kusto
traces
| where message contains "Starting scheduled purge" or message contains "Scheduled purge completed."
| project timestamp, message, severityLevel, customDimensions
| order by timestamp desc
```

## Azure AI Search contract

The function expects the Azure AI Search custom skill payload shape. The generic input names are `textValues` and `confidenceValues`. The current image-caption pipeline can also continue sending `captionTexts` and `captionConfidences`.

```json
{
  "values": [
    {
      "recordId": "0",
      "data": {
        "textValues": ["a horse hoof", "a cat wearing a hat"],
        "confidenceValues": [0.91, 0.34]
      }
    }
  ]
}
```

It returns only the accepted values in `filteredValues`:

```json
{
  "values": [
    {
      "recordId": "0",
      "data": {
        "filteredValues": ["a horse hoof"]
      },
      "errors": null,
      "warnings": [
        {
          "message": "Discarded 1 value below confidence threshold 0.35."
        }
      ]
    }
  ]
}
```

## Deployment

This repository includes its own GitHub Actions workflow for the Function App. Configure these repository secrets before enabling deployment:

- `AZURE_FUNCTIONAPP_NAME`
- `AZURE_FUNCTIONAPP_CLIENT_ID`
- `AZURE_FUNCTIONAPP_TENANT_ID`
- `AZURE_FUNCTIONAPP_SUBSCRIPTION_ID`

The workflow uses OIDC with `azure/login` and deploys with `Azure/functions-action`.

For purge execution, also configure these app settings in the Function App:

- `PURGE_JOB_SCHEDULE` if you want a schedule other than the default daily run
- `APPLICATION_IDENTIFIER`
- `AZURE_SQL_USER`
- `AZURE_SQL_PASSWORD`
- `AZURE_SQL_SERVER`
- `AZURE_SQL_DATABASE`
- `AZURE_SQL_ENCRYPT`
- `AZURE_STORAGE_CONNECTION_STRING` or `AZURE_STORAGE_ACCOUNT_URL`
- `AZURE_STORAGE_CONTAINER_NAME`
- `AZURE_SEARCH_ENDPOINT`
- `AZURE_SEARCH_INDEX_NAME`
- `AZURE_SEARCH_ADMIN_KEY`
- `AZURE_KEY_VAULT_URL`
- `AZURE_KEY_VAULT_MANAGED_IDENTITY_CLIENT_ID` only when you intentionally want to use a user-assigned managed identity for Key Vault access

For the secret broker, the Function App identity or configured Azure credential must be allowed to `set` and `get` secrets in that Key Vault. If the Function App uses a system-assigned managed identity, leave `AZURE_KEY_VAULT_MANAGED_IDENTITY_CLIENT_ID` unset so `DefaultAzureCredential` can use the system-assigned identity directly.