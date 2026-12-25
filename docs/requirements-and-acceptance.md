# Consolidated requirements and acceptance archive

This records the user's requested end state. Passing a local check is not a claim of live completion. The active goal remains open until the unfinished items below are verified.

## Transfer recovery audit - 2026-12-25

A live failure correlated a GitHub Actions checkpoint HTTP 502 with a pending, unregistered Panel upload at the same asset, work, upload and generation. The worker now retries same-stage progress counters at most twice under the existing claim. No storage PUT, registration, completion or stage transition is retried by this mechanism.

An unresolved transfer dispatch continues to occupy capacity. Once a six-hour runner window has elapsed without a run ID, that uncertain intent no longer offsets new file demand on a successfully inspected account. The completed-run search only processes missing receipts. Inventory of active runs still fails closed when incomplete.

Local checks passed 263 Python tests and 94 PostgreSQL-backed tests. The multipart fixture lost one progress response and sent each part once. Concurrent scheduling with a legacy reservation and one new file submitted one new runner, retained the reservation and reconciled a late receipt on the second history page. The failed production upload was inspected read-only and has not been replayed.

## Automatic metadata policy - 2026-12-25 user instruction

Flow requests the first lookup automatically by default. After a settled lookup, only a user request may start a fresh provider search. The first-fetch preference does not disable synchronization of verified manual fetches or saved edits. Temporary failures before a result may retry within the same bounded request. Incomplete results do not schedule another search. Background reconciliation may use existing evidence without contacting providers.

Release 881b8df passed 103 targeted tests and deployed successfully. A read-only comparison matched 16 registered asset, upload and media identities and found no differences in the supplied cast, title, description, studio or tag values. Matching saved values do not prove complete source coverage. Missing credits, manual edits, release ambiguity and independent Panel edits still require separate checks.

For a long translated synopsis, keep the complete machine translation in project data. Use a marked sentence preview only when it fits the Panel limit and no existing Flow description would be displaced. Never use a title as a synopsis. A local replay of two previously rejected source synopses produced a 993-character preview of a 1,084-character translation and a 782-character full description. These were local results with no production refresh or verification of translation accuracy.

## Immediate reliability release

- Recover database socket failures and poisoned pools; preserve SQL errors and roll back uncertain transactions. Local PostgreSQL fault-injection checks pass. Never replay writes or OAuth exchanges. Named read-only page requests may retry once after a fast connection interruption.
- Stop metadata loops after a matching record or review decision. Only identified temporary failures receive delayed retries, with three total attempts. Future, exhausted, paused and completed lookup states must not create Actions demand.
- Keep transferred files separate from processing and metadata follow-up. Preserve exact asset, upload, media, object and generation bindings and subsequent manual edits.
- Remove explicit technical/retail tag labels, including 4K, Hi-Def and DOD, from automatic genre tags. Preserve unknown/content labels, original evidence and manual edits. An older runner must not restore a retired tag policy.
- Partial provider availability belongs in collapsed diagnostics when a matching record exists. Missing/conflicting fields and total lookup failure remain actionable.

## Metadata workflow redesign - implemented locally, release verification pending

- Reference code first in a media list; clear title, coverage and synchronization states.
- Deliberate per-media and selected-media Fetch actions; no recurring fetching merely because optional fields are unavailable.
- Collect sources, normalize identities and tags, compare field evidence, review proposed values, then apply/synchronize to the exact media.
- Distinct English title and description/caption. Show published versus machine-translated provenance and unresolved fields honestly.
- Preserve every credited performer, including men and ensembles. Tests cover 32 and 128 credited performers, ambiguous homonyms and additional unresolved credits. Media Panel accepts 128 names; larger lists must remain complete in evidence and require review rather than silently sending a truncated list.

## Library redesign - implemented locally, release verification pending

- Video-first list with exact asset rows; do not mix people, studios and source entities into the default results.
- Search and combined filters for tags, performers, studios, year, destination and status; clear/reset filters, bounded pagination and responsive layouts without horizontal scrolling.
- Reuse canonical matching tags across media. Preserve source provenance and keep unrelated performers with identical names separate.
- Retain release details, full cast, source evidence and exact-media tracing.

## Existing system invariants to preserve and audit

- Normal Next.js/pnpm deployment, PostgreSQL/Supabase transaction pooling, verified TLS and build-time migrations; no Wrangler/Hyperdrive requirement.
- GitHub OAuth App account connection and safe refresh, owned repository reuse/rename detection, multiple accounts with one-to-five workers per account, demand-based dispatch and finite six-hour replacement.
- One reusable browsing runner with the configured idle window; manual watcher start/stop and onward discovery behavior; downloads and uploads execute in runners.
- Universal Dashboard connectivity configured by domain, selected/all panel access, durable panel consent until revoked, current token/permission checks, exact upload registration and Media Panel-owned processing.
- Do not delete unrelated repositories, change unrelated interfaces or overwrite the concurrent Media Panel session's work.

## Evidence and outstanding verification

The three actual references are JUR-944, NACT-231 and ROE-503. A live audit on 2026-12-24 confirmed completed jobs, matching synchronized metadata versions, registered ready Media Panel records, distinct English titles/descriptions and the newly credited cast. This does not prove every optional field is available. Later tag cleanup and UI changes still require deployment verification.

Local evidence includes database recovery, Actions demand, metadata/receipt fencing, large-cast, tag-policy and browser regression logs in ignored runtime artifacts. The expanded three-service sample audit subsequently completed all 15 scenarios with exit zero; see the dated closeout in manual-workflow-release-2026-12-24.md. Keep local, pushed, deployed and live behavior distinct in release reports.

## Complete request register - 2026-12-24

This is an acceptance register consolidated from the conversation, including superseded decisions. It is not a verbatim chat export. Repeated complaints remain open acceptance criteria until their affected behavior is checked; earlier code or deployment does not establish current correctness.

| ID | Requested outcome and current decision | Evidence / remaining acceptance |
| --- | --- | --- |
| R01 | Inspect UAV/JAV downloader projects and run their GUI locally. Keep local downloads to a chosen E: folder. | Historical setup; GUI behavior is separate from current Flow publication. |
| R02 | Watchers start and stop manually; automatically discover new releases from today onward. Older history is manually selected. | Preserve watcher tests and audit actual dispatch/stop behavior. This supersedes the earlier full-history request. |
| R03 | Independent named Flow repository; remove only the explicitly approved downloader fork. Repository was subsequently approved public for cross-account worker forks. | Historical repository actions must not be repeated against other repos. |
| R04 | Standard Next.js using pnpm, deployable on ordinary Node hosts; PostgreSQL with Supabase transaction pooling; migrations run with build. | Production build plus migrations passed locally. TLS and transient/statement-timeout recovery require continued deployment observation. No Hyperdrive/Wrangler requirement. |
| R05 | Universal Dashboard hub and versioned integration endpoints for web/desktop/mobile clients. Dashboard origin configurable, selected or all panel access. | Preserve discovery, OAuth enrollment and authorization contracts. Main Dashboard changes remain separately owned. |
| R06 | Automatically enrolled clients and durable panel approval until explicit revocation; show connected applications in Media Panel. | Consent lifetime is distinct from expiring access tokens. Refresh, revocation, account mismatch and interrupted authorization must remain distinguishable. Verify live account connection and consent separately. |
| R07 | Protect Flow with login/setup authentication and encryption-key configuration. | Existing protection retained; audit unauthorized pages/API and configuration diagnostics. Never archive credentials. |
| R08 | GitHub OAuth App, database-backed runtime integration settings, callback URL and no mandatory webhook/private-key setup for OAuth. | Preserve established auth flow and refresh concurrency tests; verify current token and workers without unnecessary reconnect prompts. |
| R09 | Multiple GitHub accounts; discover renamed/duplicate eligible repositories, reuse or fork canonical source, remove accounts safely. | Existing pool/removal tests plus live run reconciliation required. Do not confuse credentials expiry with repo permissions or rate limits. |
| R10 | Maximum five concurrent Actions workers per account, configurable lower; dispatch according to actual demand, claim many files per runner, replace within six-hour limit, stop when idle. | Earlier demand/pool tests passed, but a follow-up found scheduled probes excluded from capacity and using an independent concurrency group: five dispatched jobs can overlap a sixth probe. Durable five-slot workflow groups, all-event reconciliation and conservative legacy drain are implemented locally; 106 focused cases and the compiled browser audit pass. See runner-slots-2026-12-25.md for ownership/legacy visibility limits. Production migration remains unverified. |
| R11 | One reusable browsing runner, explicit start when absent, approximately one-hour idle policy, extend while active; browsing must not dispatch five runners. | Existing browser/runner tests retained; include lifecycle regression audit. |
| R12 | Site video menu with selection and manual transfer; runners perform downloads/uploads; progress and retry diagnostics remain visible. | Source browser/upload tests plus the 16-scenario compiled three-service audit passed; current deployed UI and later worker migration still need separate live verification. |
| R13 | Media Panel owns registration and processing; Flow owns reference metadata and sync. Exact asset/upload/media/generation tracking throughout retries and post-upload metadata. | Identity/receipt tests pass. The latest read-only comparison matched all eleven exact asset/upload/media triples and ready Panel records; see metadata-fields-2026-12-25.md. Completed file transfer must not be presented as waiting for processor or metadata. |
| R14 | Correct separate transfer, processing and metadata state; repair stuck/failed jobs without reuploading completed files. | 7 focused progress and 34 metadata-sync tests passed. Preserve historical failures as evidence, not fabricated success. |
| R15 | English title distinct from description/caption; use source English or accurate translation with provenance. Reference code remains separate. Director, studio, label, series, dates and available source fields supported. | Providers can omit fields; missing/conflicting data must stay explicit. Do not invent short titles, descriptions, captions or claim guaranteed 100% source completeness. |
| R16 | Every verified credited performer, including men and large casts; resolve English names without duplicate aliases or merging unrelated people. | 32/128-cast and homonym regressions; 129+ credits preserved in evidence and held for review because Panel allows 128 names. Uncredited cast cannot be inferred as verified. |
| R17 | Audit JAVMovieScraper, javinizer and other metadata providers; retain per-source values and analyze matches. | Provider research and implementation records in metadata provider/English/cast docs. 403/timeouts are source diagnostics, not proof matching metadata is absent. Further source availability remains auditable. |
| R18 | Sync tags, not automatic categories. Exclude technical/retail 4K/Hi-Def/DOD labels while preserving real genres/manual values. Reuse canonical labels across media. | 17 library, 2 tag-policy, 7 video-query tests passed. Raw excluded evidence retained; existing Panel tags need live cleanup verification. |
| R19 | User-defined groups are created manually in Media Panel; Flow only uses enabled existing groups with stable IDs and catalog revision. | Companion contract documented in coordination materials; integration, permissions, conflicts and stale-catalog behavior remain release acceptance items. No automatic group creation. |
| R20 | Manual metadata Fetch, selected-media Fetch, compare sources, edit, Apply and sync; no repeated fetch just for optional fields. | Default automatic-new preference off; 4 preference tests and 27 jobs/API tests passed. Manual result cannot silently apply or sync before Apply. Optional initial automatic mode clearly labeled. |
| R21 | Professional compact console, responsive tables/cards, minimal horizontal scrolling and excess buttons. Rebuild Library and Metadata. | Desktop/mobile browser checks passed; Library full cast/filter/trace and Metadata stale-edit/review checks passed. Visual deployment review remains required. |
| R22 | Library is video-first with search, tag/cast/studio/year/panel/status filters, pagination and full trace. | 7 video-query tests and browser audit passed; duplicate reference codes remain separate asset rows. |
| R23 | Clear workspace and factory reset options with appropriate scope and safety. | Existing reset functions retained; new preference preserved on workspace clear and reset by factory clear. Recheck reset/UI tests without touching production data. |
| R24 | Media Panel Stats becomes Workers with integrated multi-account worker management in the same Nileframe repository and consistent design. | Panel source has the Workers page/configuration in the same repository. Current local audit: eight worker-management suites/61 tests pass; separate real PostgreSQL audit passes 28 pool/policy tests and the managed processor exact-claim/stale-write integration case. Full authenticated live UI/account provisioning remains unverified; no Panel source changed in this audit. |
| R25 | Coordinate concurrent sessions, audit local services and live data, push scoped changes, verify deployment; archive every requirement and evidence. | This register and release audit are tracked. The 16-scenario local three-service audit passed. Scoped source pushes and deployment receipts are recorded; final production metadata repair and live UI verification remain open. No unrelated repository deletion or source edits authorized. |
| R26 | Resolve the actual release identifier from source records across supported platforms, independently of whether the title is accurate. Never confuse routing or episode IDs with a JAV release code. | Source-first worker/API path and guarded MissAV route repair published in 1f7e73f. Nine actual source-route corrections and original identities verified live. Generic explicit fields are tested; per-platform live coverage and unavailable/non-JAV source handling remain open. |
| R27 | Show only registered, still-present media in Metadata; reconcile deletions, remove active Flow rows and indexes, and preserve audit history separately. | Flow 30ae158 and Panel receipt 3391b5f7 published. Live read-only cross-DB check confirmed all 67 retired records absent and all 28 remaining registered records present, zero overlap or archived claim credentials. Eight regression tests and Metadata browser scope/Trace checks passed. The new deletion scenario passed in the 16-scenario isolated HTTP run completed at 2026-12-24T20:55:17Z; see http-audit-2026-12-25.md. Counts above are historical snapshots, not current inventory. |
| R28 | Permanent media-ID non-reuse independent of filename options, for photos/videos and all insertion/import/worker paths; retain exact compact reservation history with measured space use. | Published to Panel main 4a903297 after CI 51627272633 production build and local types/lint, 116 Jest and 78 worker regressions. Real PG covers rollback, concurrency, imports, retired IDs and storage size (1M generated values: 64KiB unchanged; 100k sparse IDs: about 5.6MiB). Existing URLs preserved; future issued IDs remain spent. Erased history and restoring older uniqueness state have documented limits. Docker-context omission was fixed in Panel 213a37c9; deployment 8830076321 succeeded and a subsequent read-only check found the identity schema installed and media trigger enabled. No destructive production uniqueness test was performed. |
| R29 | Automatically fetch missing metadata and sync verified results without per-item approval; preserve explicit later opt-out and bounded work. | Supersedes the previous manual-first policy. Flow 91165f7 deployed successfully; migration 0031 and enabled preference verified live. Combined 97 PostgreSQL tests and 16 HTTP scenarios passed, including automatic exact-media sync without Apply/reupload. All five saved pending candidates pass current verification/merge preflight. Production receipt updates remain pending the next authenticated workspace wake-up or scheduled runner; no maintenance scan has occurred since deployment in the checked snapshot. See automatic-metadata-2026-12-25.md. |

## Release evidence ledger - manual workflow and video Library

- Final combined `pnpm build` through `node .runtime/run-audit.mjs --test-build --once`: passed, including all migrations, TypeScript and static generation (Dec24).
- PostgreSQL suites: jobs/API 27, metadata sync 34, progress 7, pool 30, preferences 4, metadata library 17, video query 7; tag policy 2. These are focused suites, not a claim that the entire repository test suite ran in one command.
- Browser checks: Library at 1440/390 widths, full 32-person cast, filters/reset/URL/exact trace; Metadata manual selected fetch, Apply gate, stale-edit handling, source comparison and mobile fit. Console assertions passed across populated/empty pages and widths; process cleanup is tracked separately.
- Safe nonsecret logs/screenshots are under ignored `.runtime/`; durable test code is committed with the release. Runtime credentials, DB URLs, bearer tokens and cookies are excluded from this archive.
- Scoped changed runtime/new-test ESLint checks passed. Broader changed-file lint also reports existing explicit-any violations in the large jobs test file and two unused-variable warnings; this is not represented as a clean repository-wide lint run. The new test callback uses an explicit type; its 27-test PostgreSQL suite was rerun and passed.
- Remaining release gates: push and remote SHA; live health release marker and migrations; actual three media receipts/tag policy; Actions demand; finish the isolated sample end-to-end transfer audit.

Deployment follow-up: `3c666fc` was pushed and its live marker and migrations 22/23 were verified. See [the release ledger](manual-workflow-release-2026-12-24.md). The isolated HTTP audit subsequently passed actual download/upload/registration and no-duplicate reconciliation, then identified a large-cast manual Apply body limit. Its bounded-limit regression now passes in the 28-test jobs/API suite. Full destination metadata/processing and live tag cleanup remain open.


The expanded three-service HTTP audit completed all 16 scenarios with exit zero at 2026-12-24T20:55:17Z. See [the exact scope and exclusions](http-audit-2026-12-25.md). This supersedes earlier incomplete 16-scenario run notes, but does not establish deployment success or validate the subsequent worker-slot changes.


The Dec25 companion Panel audit changed no Panel source. Worker management: 61 tests/eight suites passed, then the independent real PostgreSQL reservation/reconciliation tool passed 28 pool/policy tests plus its managed processor integration case. Counts overlap and are not summed as unique coverage.

## Current verified follow-up — 2026-12-25

This supersedes older pending-state snapshots above without changing the requirements. Flow3fc7260 deployed successfully (deployment8843404423). Scope compatibility fencing, saved-text retries and approved supplemental field recovery are active. The previous full repository run passed337 TypeScript tests;186 Python tests and16 compiled three-service HTTP checks passed. The latest supplemental/language-recovery change passed26 focused PostgreSQL tests and a production build with35 migrations.

Live exact-media checks confirmed eleven registered ready media rows, with titles distinct from descriptions where descriptions exist. URAD-056 received its saved-source English description automatically and then recovered stale language warnings (version6 synchronized); WNZ-305 recovered its stale pending-language warning (version4 synchronized, now synced rather than partial). Three saved Jav321 review records were automatically approved without a fresh provider lookup. Their final sync receipts are still being checked. Missing cast/description fields remain unresolved requirements, not inferred success.

A subsequent live demand audit found metadata-only synchronization jobs counted as parallel file demand. A dedicated regression fix is under validation; existing uncertain admission reservations remain protected. Do not interpret green historical worker tests as proof of this newly observed case. Authenticated visual UI verification and the broader remaining source/cast audit remain open.

The metadata-only demand regression fix subsequently passed46 real PostgreSQL tests, full TypeScript, scoped ESLint and diff-check. It preserves actual file parallelism, admission reservations and claim semantics; deployment observation remains separate.
