# Reference-code precedence correction

The current queue showed title codes such as IPTD-318, FSET-335, PSD-309 and KIBD-016 assigned unrelated DM identifiers. The browser/watcher worker inferred from URL before title; browse transfer creation then accepted that inferred value as authoritative.

Inference now ranks non-URL title/filename evidence first, limits URL inference to the decoded pathname (not host/query), excludes common episode/technical labels and returns no match for multiple distinct codes in one title. A user's explicitly entered manual code remains authoritative. TypeScript and Python use the same rules. Server-side browsing recomputes cached display/selection codes, and watcher ingestion recomputes worker-reported codes rather than trusting an older runner's URL-first result.

Validation: three TypeScript inference tests, 115 offline Python worker tests and 30 PostgreSQL API tests passed during this change. Generated worker source updated. This prevents new bad assignments; it does not silently rewrite existing jobs or approved Panel metadata. Existing affected jobs require an exact-asset repair using the reference-code edit/version fence, retaining transfer/upload/media identity and invalidating obsolete metadata claims. That live repair remains open.

## Live repair inventory

Read-only inspection found nine mismatches. All were unregistered (`media_id` null), version zero, lookup failed and without editorial patches. Exact IDs and snapshots are retained in ignored runtime repair-plan artifacts. The normal reference-code API must be used with a fresh version check before each repair; this snapshot is not authorization to merge records or overwrite later edits.

| Asset prefix | Current code | Title code |
| --- | --- | --- |
| 4ecba24c | DM-70 | KIBD-016 |
| befe8ad4 | DM-13 | MNT-010 |
| bd4b25da | DM-13 | URAD-056 |
| 7efe779d | DM-80 | IPTD-318 |
| b221a199 | DM-13 | PSD-309 |
| 881f1b46 | DM-70 | WNZ-305 |
| 70c6f342 | DM-67 | PBD-036 |
| 28a2f459 | DM-13 | FSET-335 |
| 62f74e1d | DM-79 | IPTD-306 |

The computer-use browser session could not initialize (`failed to write kernel assets`), so no authenticated production correction has been performed. Other testing continues. Health release `pg-client-pool-title-reference` distinguishes a deployment containing both the pg adapter and title-first inference changes from the previous shared marker.

## Source-record resolution work in progress

Live read-only inspection established the precise MissAV source format: `/dm70/kibd-016`, `/dm13/mnt-010`, `/dm80/iptd-318`. The routing prefix is not the release identifier; the last segment is the source record's release key. Local inference now recognizes this site-specific contract independently of the title. Explicit page identifiers (JSON-LD Movie/VideoObject/Product identifier/sku/productID, matching microdata, data-video-code and labeled definition/table fields) are extracted with per-field evidence; contradictory identifiers are held as conflicts.

Direct normal HTTP checks returned 403 for the two queued MissAV domains and 200 for Huangguo. This is not evidence that every platform has an independent JAV release code. The resolver must distinguish route evidence, fetched fields and missing identifiers rather than treating a blocked page or episode-local ID as a verified movie reference.

An unpublished worker/API path supports source resolution before metadata lookup, including requests with no initial code. It fences source URL, metadata task token/account/lease and expected code/version, preserving transfer identities and reviewed metadata. A source conflict terminates lookup for review rather than repeatedly dispatching tasks. The API suite passes 32 tests, including resolution fencing and an unpublished migration limited to the demonstrated dm routing bug. Migration tests preserve transfer state/attempts/bytes, skip reviewed metadata, queued metadata work and unrelated explicit codes, and prove idempotence. No deployment or production repair is claimed for this unfinished work.

## Resolver release gates

The resolver implementation is ready for scoped publication: combined Next build, TypeScript, scoped ESLint, four inference tests, 119 offline worker tests and 32 PostgreSQL API tests pass. New worker tests prove resolution precedes provider lookup and reviewed conflicts finish for review without querying the wrong ID. The UI can request source resolution with a blank code. Same-host page fetch failures may use the explicitly recognized MissAV source-route contract; this is recorded as route evidence, not a fetched HTML field.

Migration 0024 repairs only version-zero, patch-free records whose old DM code exactly matches their source routing prefix. It locks metadata task rows, rechecks eligibility, invalidates obsolete candidates, and does not queue a metadata provider fetch. Previously completed registered media retain their completed transfer stage and file binding; only metadata sync is queued. Failed transfers remain failed and are not automatically restarted. Tests cover idempotence, edited records, active requests, unrelated explicit codes and completed registered media.

Broader platform field coverage remains open: MissAV's demonstrated route format is verified, generic explicit identifier parsing is fixture-tested, direct source HTTP was blocked for MissAV in this environment, and unrelated episode platforms may have no JAV release code. Publication must not be described as universal source coverage or guaranteed source availability. Live migration application and all nine actual repair outcomes still require verification.

## Live verification after publication

Migration 0024 is applied. A read-only comparison against the saved pre-repair nine-record inventory confirms all nine expected codes and all nine original asset/upload pairs (`allExact:true`). Three registered records subsequently showed matching metadata and synced versions: FSET-335, WNZ-305 and URAD-056. PSD-309 remains registered and fully processed, but its pre-existing `metadata_sync_pending` failure exhausted its previous worker budget; a separate one-time, metadata-only recovery is being tested. The other five files still need transfer completion checks, including newly observed ValueError retries. Correct code repair does not establish completed transfers or full metadata enrichment.
