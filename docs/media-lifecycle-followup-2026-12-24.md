# Media presence, audit and permanent identity follow-up

User requirements: Metadata lists only registered media that remain in the connected Panel; media needing metadata still appears for repair. Confirmed deleted media is removed from active Flow records/indexes. Audit history is retained separately. Every Panel media ID is independent of filename settings and must remain permanently reserved after deletion; a re-upload is a new media identity.

Flow implementation was published in `30ae158865b4fdd36dac2874e76fdaf5e74d7c72`. It reconciles completed as well as unfinished registered media, using the exact authenticated upload receipt and all original identity/hash/object/generation bindings. Only explicit `mediaState: deleted` permits removal; missing fields, timeouts, authorization failures and mismatches do not. The transaction archives the job/events/candidates without claim credentials, removes the active job and children, and removes only unreferenced derived library entities. Shared entities remain. Archive rows use JSONB/normal PostgreSQL TOAST storage and are not duplicated per refresh. An explicitly confirmed Flow reset also clears this archive; it does not reset Panel-issued IDs.

The companion Panel session owns the generic receipt extension and permanent issued-ID registry. Receipt source validation must recognize legitimate canonical MP4 conversions, while a reused ID/different object returns a conflict rather than confirming the old file. ID registry work must cover photos/videos, registration, imports, deterministic URL IDs, concurrent creation, idempotent retries, restores and explicit IDs. No registry TTL or probabilistic filter may release an issued ID. Historical deleted IDs with no remaining evidence cannot honestly be claimed as reserved; retained historical IDs must be seeded. Storage overhead must be measured before reporting an estimate.

Automatic metadata audit found the live preference enabled but 93 records not requested, 84 without codes. The initial scheduler skipped code-less downloads before source resolution existed. Local queueing now schedules initial resolution once when opted in, and migration 0027 backfills only missing/not-requested tasks. It preserves reviewed, approved, no-match and exhausted outcomes and respects opt-out. This is not repeated enrichment on every poll.

Local evidence so far: eight progress/deletion tests, five preference/backlog/reset tests, seventeen library tests, seven video query tests and thirty-two API tests passed during development. Final combined build, browser scope changes, companion contract integration and production confirmation remain open. Active-transfer ValueError retries and one rejected runner identity are separate unresolved findings from live logs.

## Scoped release readiness

Media Panel receipt-only commit `3391b5f708c45a1f12686e5e789809530fe18215` is pushed with remote SHA verified. The six-file change passed 92 tests across five suites, full TypeScript and scoped lint. The permanent allocator is not in that commit.

Flow's combined production build passed all migrations, TypeScript and compilation. The updated Metadata browser audit passed registered-only scope, selected fetch, review freshness, desktop/mobile layout and an explicitly deleted, read-only historical Trace. Progress tests verify hard removal from active jobs, retained events/candidates in the separate archive, no archived claim credentials, and no deletion for unknown/mismatched/outage receipts. Backlog tests verify no-code opt-in, opt-out, preservation of approved/no-match tasks and reset behavior. Native PostgreSQL JSONB/TOAST stores one archive per retired job; no claim is made that detailed audit history is constant-size forever.

Publication still requires live confirmation of both receipts and Flow purging. The issued-ID sequence/registry, historical coverage and measured storage overhead remain independently in progress. Worker ValueError and queued-run commit mismatch remain unresolved, separate from deletion safety.

## Live deletion verification

The deployed database has migrations 0026/0027. Read-only cross-database checks subsequently found 67 retired Flow records; all 67 media IDs were absent from the exact `nileframe.nadith.pro` media table. All 28 remaining registered Flow records were present in that Panel. Zero active/archive identity overlaps and zero archived claim credentials were found; 767 historical events were retained. Xhub had no active or retired records in this snapshot. This is point-in-time evidence, not a claim that later deletions are observed immediately without reconciliation traffic.

Completed-media reconciliation now avoids writing a new event when status, stage and error have not changed. Its regression preserves the original event count on a subsequent receipt check. The permanent Panel-issued-ID allocator remains a separate companion change under integration testing.
