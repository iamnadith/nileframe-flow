# Worker repository removal and reconnection

2026-12-28 hotfix, scoped independently of the ongoing source, mapping and watcher work.

Removing an account revokes its Flow credentials and disables its configuration. Historical worker enrollment and dispatch records remain to account for runners whose termination has not been confirmed. Reconnecting that removed account now clears its active repository ID/name, workflow pin, worker version and capacity-verification state before provisioning. It rediscovers a full Flow fork rather than inheriting a deleted worker repository selection.

An already-connected account whose saved numeric repository lookup returns 404 now enters the same source-network discovery path. Existing renamed forks are reused by verified numeric identity and ownership; otherwise Flow creates a full source fork. The source owner uses the source repository. The synchronization precheck also recognizes a missing pin as needing provisioning. A 401, 403 or rate-limit failure does not authorize provisioning or discard historical reservations. GitHub can mask inaccessible repositories as 404, so recovery never treats a 404 as evidence that historical runners have terminated.

Verification used a separate checkout containing only this hotfix and disposable local PostgreSQL. The origin/enrollment/recovery suite passed 20 tests, including removed-account OAuth reconnection, missing-pin reuse/create, source-owner fallback, permission and rate-limit failures, and retained enrollment history. Seventeen source-sync/runner-slot tests passed. Full TypeScript, scoped ESLint and diff whitespace checks passed in that isolated checkout. No production database records or GitHub repositories were deleted by this fix. Live reconnection and hosted transfer verification remain deployment checks.

## Historical repository and workflow-state follow-up

Read-only production checks confirmed the active account points to `nadithpro/nileframe-flow` (1514778868), while retained enrollment history still includes the deleted repository (1508411989). The new fork's worker workflow exists and was disabled. The account reported a generic workflow-permission 403; the stored message does not identify the exact request, so that particular denial is not attributed to a specific operation without further live evidence.

The pool now skips controlling historical repositories that return 404. Missing historical inventory prevents retirement of unresolved dispatches; those owners continue consuming capacity, while independently available slots remain usable. Accessible prior repositories and genuine API failures retain their admission fences. Workflow state transitions first read the state, skip redundant enable/disable mutations, and verify actual changes. Permission errors distinguish workflow reads, activation and shutdown.

The follow-up passed all 64 PostgreSQL-backed pool tests in the isolated checkout, including missing historical repositories with and without unresolved owners, state-transition idempotence and denied activation. Full TypeScript, scoped ESLint and whitespace checks passed. No production configuration was mutated during these read-only checks. Actual activation with the deployed account's OAuth grant remains a deployment verification gate.
