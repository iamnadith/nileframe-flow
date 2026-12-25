# Scoped metadata rollout safety

The Jav321 backfill initially used ordinary queued/running states. During a rolling release, an older backend and worker could claim that row without understanding its requested provider. The compatibility boundary now lives in PostgreSQL as well as the worker API.

## Contract

`X-Flow-Metadata-Scopes: jav321,saved-text` advertises supported scopes. The parser accepts only those two case-sensitive values; unknown values confer no scope. Worker credentials remain mandatory. Ordinary unscoped work retains the legacy protocol.

Scoped tasks retain private states for their entire lifecycle: `scoped_queued`, `scoped_running`, `scoped_review`, `scoped_approved`, `scoped_no_match`, and `scoped_lookup_failed`. Public job/detail responses project them to the existing names. Claim, work-state and auxiliary-demand responses expose scoped work only to a capable worker. Result callbacks must also advertise the matching scope and hold the current claim. Scoped lookups cannot rewrite an asset reference from its source page.

Migration 0035 quarantines outstanding legacy scope claims, clears their credentials and makes their old callbacks fail closed. A CHECK constraint prevents an older backend from putting a scoped row back into an ordinary state through retry or manual-fetch SQL. New explicit full Fetch clears the scope atomically and keeps its normal protocol. Old UI actions that attempt an invalid scope/state transition can fail during rollout; they cannot silently dispatch an incompatible lookup.

The migration repairs a wrongly consumed Jav321 generation once when the current automatic metadata has no actual Jav321 provider record/provenance or Jav321 result error. Existing provider errors, including a real 404, are not granted another generation. Paused/deleted/cancelled/manual/review records are excluded. Neither this migration nor polling recreates a permanent missing-field backfill loop.

## Source inventory

- `tasks.ts`: private claim/running/result state, source-reference fencing, automatic/manual approval settlement, public detail projection, synchronization busy guard.
- `index.ts`: public job projection, capability-aware work-state and auxiliary demand, scope-preserving runner retirement.
- `metadata-scope.ts`: closed capability parser and shared SQL predicates/projections.
- `github-pool.ts`: app-level demand includes private queued/expired-running states; existing reservations, per-account caps, uncertain owners and old-transfer-SHA grace are unchanged.
- `maintenance.ts`: scoped exhaustion, due retry, terminal timer cleanup; invokes saved-text validation-timer recovery before requeue.
- `metadata-auto.ts`: automatic review reconciliation preserves private terminal states.
- `metadata-retry.ts`: approved-gap retries retain the scope and private queue state.
- `metadata-text-recovery.ts`: finite saved-text generations start privately and recognize private settled tasks.
- `metadata-tag-cleanup.ts`: private active/review tasks block concurrent cleanup.
- `0035_scoped_metadata_rollout.sql`: rollout quarantine, one-time repair, constraint and reset function replacement; reset refuses a live scoped lease.
- `tools/audit-local.mjs`: current-worker header and valid private fixture state.

Read-only inventory also covered `jobs.ts` (reference edits already clear scope/claims), `metadata-preferences.ts` (initial work is deliberately unscoped), `github-removal.ts` and `runner-retirement.ts` (no direct metadata SQL), `processing.ts` (exact-media deletion removes task), all migrations and every `metadata_tasks` occurrence in server sources. Historical migrations remain unchanged. The worker Python/header implementation and saved-text retry-policy helper are owned separately by the coordinating session.

## Validation boundary

Disposable PostgreSQL tests cover old predicates, new HTTP APIs, scope/state constraints, public projection, migration exclusions, real-provider 404 settlement, same-scope claims, wrong/missing capability callbacks, retirement, reset protection, review settlement and worker pool demand. These are local implementation checks, not a claim that every external catalog publishes every cast member or description. Production build/deployment and exact-media receipts remain release-owner gates.

## Coordinated release validation

The production Turbopack build passed with all 35 migrations and TypeScript checks. The compiled startup audit promoted exact saved metadata before any HTTP request and retained API authentication. All 16 local three-service HTTP checks passed, including real file transfer, lost-registration response recovery, automatic metadata synchronization, manual-edit preservation, processing, resumable upload, exact deletion receipts and revocation. Generated worker source matches Python; all 186 Python tests and scoped ESLint passed.

Saved-text validation failures now retain strict output checks and receive bounded retry timers (10/30 minutes, three total attempts). Existing failed saved-text work can recover its missing timer without resetting attempts or modifying metadata. Input-limit failures remain terminal. These checks do not prove external catalog completeness or resolve every live missing field; deployment and subsequent exact-media receipt checks remain necessary.

Final full repository PostgreSQL-backed TypeScript suite: 337 passed, zero failures (.runtime/pg-audit-80a9f305-bea6-4a70-abe4-90720cd1ae4a).

## Supplemental English fields and saved language flags

A supplemental provider can return a mixture of English and unresolved native fields. Only for server-authorized supplemental tasks, field selection now omits untranslated/non-Latin patch fields before validating the remaining candidate; original candidate data stays unchanged for source review. Each retained field still requires exact-code authorized provenance. The merge preserves prior values and manual edits, and preserves full cast evidence. Saved review candidates use the same admission logic without fetching them again.

A bounded maintenance pass also repairs stale language flags using exactly one latest, current-task-generation approved candidate with verified English value/proof matching the saved value/proof. It changes warning entries only, advances the version once and queues normal sync. It does not fetch providers, reset attempts, repair ambiguous evidence, or overwrite patch/provenance/manual edits. Tests include concurrency, repeats, stale generations, missing/multiple candidates, opt-out, conflicts, paused/deleted/running media and exhausted lookup budgets.

Validation: combined automatic/scoped/language-recovery PostgreSQL suites passed 26 tests; agent additional three recovery suites, full TypeScript, scoped ESLint and diff-check passed; production Turbopack build with 35 migrations passed. Live run 51785406645 completed successfully; URAD-056 version5 description was confirmed synced to exact Panel media081810060920. Remaining absent provider fields are not claimed complete.

## Cast parser follow-up — 2026-12-25

The actual JavDB parser ignored equivalent labels Actress(es) and Japanese U+51FA U+6F14 U+8005. Each failed fixture returned zero of two credited people before the change; both now retain two of two. Five regressions cover all credits across adjacent male/female rows, native names, duplicate credits, sidebar/recommendation exclusion and exact-reference rejection. All191 Python tests passed and generated worker source was regenerated.

Fresh bounded public JavDB/Jav321 checks of IPTD-306, IPTD-318, URAD-056, WNZ-305 and JPDRS-1665 did not verify additional names. Available matching detail pages still returned a single credit; other requests timed out, returned404 or had no exact match. A conflicting native JavDB name is not evidence of an additional person. The parser fix is proven; complete cast coverage remains unproven. Source response evidence is in ignored .runtime/focused-cast-source-audit.json. Do not infer a minimum of two credited names or repeatedly queue unavailable sources.

After the prior supplemental release, all eleven Flow metadata versions matched their synchronized versions. An independent exact asset/upload/media comparison against Panel checked title, description and performer values for all eleven and found zero discrepancies. This proves sync accuracy for saved fields, not source completeness.

The next cast pass found an additional actual-parser omission: repeated identical cast-row labels overwrote earlier rows in a dictionary. Cast rows are now accumulated directly before name/entity extraction; the scalar metadata dictionary remains separate. A new fixture requires two separate Actors rows to retain both identities. All192 Python tests pass; source generated again. This remains a parser correctness fix, not a claim that newly credited people were found for the five unresolved live records.

The cast view now retains unresolved-only credits and recognizes Jav321 and Wikidata evidence links. A rendered React audit passed unresolved-only output, English-name labeling, exact allowed provider hosts and rejection of a lookalike hostile host. TypeScript/scoped lint passed. Deployment8843500784 for336607d succeeded.
