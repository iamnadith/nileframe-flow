# Worker repository removal and reconnection

2026-12-28 hotfix, scoped independently of the ongoing source, mapping and watcher work.

Removing an account revokes its Flow credentials and disables its configuration. Historical worker enrollment and dispatch records remain to account for runners whose termination has not been confirmed. Reconnecting that removed account now clears its active repository ID/name, workflow pin, worker version and capacity-verification state before provisioning. It rediscovers a full Flow fork rather than inheriting a deleted worker repository selection.

An already-connected account whose saved numeric repository lookup returns 404 now enters the same source-network discovery path. Existing renamed forks are reused by verified numeric identity and ownership; otherwise Flow creates a full source fork. The source owner uses the source repository. The synchronization precheck also recognizes a missing pin as needing provisioning. A 401, 403 or rate-limit failure does not authorize provisioning or discard historical reservations. GitHub can mask inaccessible repositories as 404, so recovery never treats a 404 as evidence that historical runners have terminated.

Verification used a separate checkout containing only this hotfix and disposable local PostgreSQL. The origin/enrollment/recovery suite passed 20 tests, including removed-account OAuth reconnection, missing-pin reuse/create, source-owner fallback, permission and rate-limit failures, and retained enrollment history. Seventeen source-sync/runner-slot tests passed. Full TypeScript, scoped ESLint and diff whitespace checks passed in that isolated checkout. No production database records or GitHub repositories were deleted by this fix. Live reconnection and hosted transfer verification remain deployment checks.

## Historical repository and workflow-state follow-up

Read-only production checks confirmed the active account points to `nadithpro/nileframe-flow` (1514778868), while retained enrollment history still includes the deleted repository (1508411989). The new fork's worker workflow exists and was disabled. The account reported a generic workflow-permission 403; the stored message does not identify the exact request, so that particular denial is not attributed to a specific operation without further live evidence.

The pool now skips controlling historical repositories that return 404. Missing historical inventory prevents retirement of unresolved dispatches; those owners continue consuming capacity, while independently available slots remain usable. Accessible prior repositories and genuine API failures retain their admission fences. Workflow state transitions first read the state, skip redundant enable/disable mutations, and verify actual changes. Permission errors distinguish workflow reads, activation and shutdown.

The follow-up passed all 64 PostgreSQL-backed pool tests in the isolated checkout, including missing historical repositories with and without unresolved owners, state-transition idempotence and denied activation. Full TypeScript, scoped ESLint and whitespace checks passed. No production configuration was mutated during these read-only checks. Actual activation with the deployed account's OAuth grant remains a deployment verification gate.

## Stalled browser and pending-transfer audit

The 12:10 UTC read-only snapshot showed one observed browse dispatch bound to deleted repository1508411989, no live worker credentials, and no Actions runs on the current fork1514781143. Three jobs were queued, three failed with source403 and50 were completed. The account had four admitted slots and the uninformative error `Cannot check GitHub Actions.`

A real PostgreSQL reproduction identified the dispatch blocker: `dispatches_slot_owner` enforced uniqueness on account/slot although GitHub concurrency slots and the scheduler are scoped to repository. Migration0045 replaces that index with account/repository/slot uniqueness, retaining uniqueness for unknown-repository slots as well. The existing account-wide admission budget still counts historical owners; no reservation is released or increased account limit introduced.

Only current authorized repository/budget browse dispatches satisfy browse demand and appear as the current runner. Revoked/removed accounts can be replaced by a healthy account; a transiently unavailable current account remains reserved. The browser status distinguishes queued work without a dispatch, startup, missing-heartbeat stalls, live heartbeats and account failures. Network failures identify the safe GitHub operation without exposing URLs/tokens. Database timeout/connection errors keep their own diagnosis.

Validation:66 pool tests and40 API tests passed, full TypeScript/scoped ESLint passed, and a43-migration production build passed in an isolated checkout. The first isolated build could not resolve the junctioned dependency directory; a fixture-only additional-root setting resolved it. Production Next configuration is unchanged. The new regression retains an old slot1 and dispatches a browser and transfer on the replacement repository without violating the account budget. Actual deployed dispatch/heartbeat/file completion is still an open gate.
