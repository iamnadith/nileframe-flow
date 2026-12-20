# Per-media identity and reconciliation

Media Panel owns registration, authoritative media IDs, processing, publication, and playback. Flow owns its discovery catalogue, metadata versions, worker jobs, destination bindings, and synchronization log.

## Stable identity chain

| Identity | Owner | Meaning |
| --- | --- | --- |
| Work UUID | Flow | A logical work with a verified reference code and its provider namespace |
| Source item UUID / external source ID | Flow + provider | One discovered page or episode; canonical URL retained as evidence |
| Asset UUID | Flow | A particular source/version/quality/file; size and SHA-256 identify received bytes |
| Job UUID | Flow | One durable unit of work, independent of a runner process |
| Claim token and generation | Flow | Current attempt's authority; late writes from a retired claim are rejected |
| Destination installation UUID | Nileframe Dashboard | The exact connected panel; hostname changes cannot silently create a different binding |
| Upload job UUID | Media Panel, supplied idempotently by Flow | One upload intent, retained across lost responses and retries |
| Object key / storage reference | Media Panel | Exact storage object; signed URL strings are not identities |
| Media ID | Media Panel | Returned by confirmed registration; never guessed or recreated in Flow |
| Metadata revision | Each system | An optimistic concurrency boundary for one exact media binding |

Titles, filenames, poster URLs, and thumbnail similarities are never synchronization keys. A repeated reference code is not proof of identical files: editions, episodes, parts, source versions, and qualities remain separate assets. Unverified code matches stay separate until reviewed.

## State evidence

- **Uploading:** upload intent and signed part grants exist; completed part numbers and ETags are durable checkpoints.
- **Uploaded:** Media Panel confirms the finalized object's exact size. A local byte count is insufficient.
- **Registering:** the stable upload job is submitted or being reconciled; a missing response leaves the outcome unknown, not failed or complete.
- **Registered:** Media Panel returns the authoritative media ID for that upload job. Bind it once and reject a conflicting replacement.
- **Processing:** poll the same panel upload/media binding for processor state. Processing failure does not enqueue a new upload.
- **Completed:** the panel reports its terminal successful processing state. Retain the source, asset, upload, object, media and metadata revision links.

## Recovery and metadata

Every event carries the work/asset/job/destination identifiers available at that stage, an event ID, stage, attempt, timestamp, actor, and sanitized details. Never store access tokens or signed media URLs in events. UI history is a view of this durable log rather than a collection of transient progress messages.

Before retrying, read the existing upload job. Reuse completed parts, reconcile finalized objects, and ask for its existing registration result. Unique database constraints prevent duplicate external-asset and panel-media bindings. A worker's authority is checked at claim, heartbeat, progress, upload coordination, registration, and completion.

Metadata is versioned with per-field sources. Synchronization targets a specific destination installation and Media Panel ID and includes the external asset ID plus the expected remote revision. Changed bindings, deleted media, revoked access, and revision conflicts stop the update. Fields edited locally since the last sync become conflicts; automatic refresh preserves those values. Resolved changes get a new version and an append-only audit event.

## Required verification cases

- Repeating create/complete/register after a lost response retains one destination media ID.
- Two workers racing for one job produce one current claim; a stale worker cannot finish it.
- Identical titles with different codes and identical codes with different assets remain distinct.
- An asset, media ID, destination, or revision mismatch is rejected without mutating metadata.
- Account, application, grant, connector or local upload permission revocation blocks the next operation.
- A processing error retains the original upload/media binding and can be retried without reupload.
- Manual metadata edits survive automatic refresh and appear as reviewable conflicts.
