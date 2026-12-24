# Manual metadata and video Library release - 2026-12-24

Implementation commit: `3c666fc3b1debaa392ff0939969db99f7a7ca7e3` on `iamnadith/nileframe-flow/main`. Remote SHA was checked after push.

## Deployment evidence

- Public health returned HTTP 200, release `manual-metadata-video-library`, status `ok`, database `ready`.
- A read-only PostgreSQL transaction confirmed migrations `0022_manual_metadata_preferences.sql` and `0023_manual_review_gate.sql` applied.
- Public homepage/bundle inspection returned HTTP 200 and retained separate Dashboard authorization and Media Panel approval diagnostics. This does not replace authenticated UI testing.
- The three exact assets JUR-944, NACT-231 and ROE-503 remained `completed`, with stage `completed`, no job errors and matching metadata/synced versions (11, 10 and 12 respectively). All retained distinct titles/descriptions and two currently credited names. This establishes stored state, not completeness of every possible cast credit.
- Dashboard connection was recorded as connected. Enabled GitHub account `nadithpro` was ready with no stored error and limit five. Removed account `iamnadith` was disabled; its historical 401 is not the active account's state.
- Latest three visible Actions runs finished successfully. No active run appeared in the five-run GitHub snapshot. The one-time tag cleanup tasks were still queued at attempt zero; tag cleanup on the destination remains unverified.

## Local checks

The final combined production build passed all 23 migrations, compilation, TypeScript and static generation. The jobs/API suite was rerun after final test typing changes: 27 passed. Focused results for manual gate, metadata sync, canonical tags, video queries and browser workflows are indexed in [the acceptance register](requirements-and-acceptance.md).

Scoped runtime/new-test lint passed. The broader jobs test file retains existing explicit-any lint errors; the repository-wide lint is not declared clean.

## Open acceptance work

The isolated three-service HTTP audit now passes real Dashboard enrollment, consent, Flow setup, Panel membership sync, durable approval after a later sign-in challenge, actual worker file transfer, authoritative registration and reconciliation without another media row or upload. Its detached Media Panel fixture was missing the newer processing module imported by instrumentation; the harness now copies the matching processing sources into its isolated worktree.

The large-cast manual Apply scenario then exposed an additional 32 KB approval-route body limit. The worker-result route already accepted one megabyte. Approval now uses the same explicit one-megabyte byte budget while other routes retain their limits. A PostgreSQL regression accepts 128 credited names plus more than 32 KB of evidence and rejects oversized evidence without incrementing the metadata version. The updated jobs/API suite passed all 28 tests. The full HTTP scenario, destination metadata, processing and remaining scenarios still need a complete rerun; they are not counted as passing.

The harness now supports opt-in child output and terminates only its own tracked Windows process trees. Output-drain waits are bounded after shutdown. The focused four-test preference suite passed with this cleanup path.

Authenticated production interactions, queued tag cleanup receipts, full worker lifecycle and the separately owned Media Panel Workers page remain open. No production credentials or private connection material are included here.

## Subsequent verification

Read-only destination inspection confirmed all three original media ready with matching synced title/description/cast, distinct title and description, no pending translations and no 4K/Hi-Def/DOD tags. NACT-231 still carries a cast-review flag. Exact whole-label `LTX Crack` / `LTX破解` distribution markers have now been added to the automatic tag exclusion policy; existing approved/manual values have not been silently rewritten. Two TypeScript policy tests and 116 offline Python worker tests pass.

The combined isolated HTTP run passed actual transfer, registration, no-duplicate reconciliation and manual review/Apply sync of 128 names, tags, caption and description to the precise registered media. It then terminated on local Media Panel process memory exhaustion before the remaining groups/processor/revocation phases. This supersedes the earlier Apply-body-limit failure but is still not a complete end-to-end pass. The harness is being adjusted to restart only its isolated Panel process between phases while preserving its database, storage and exact identities.

## Complete isolated HTTP audit

At `2026-12-24T15:27:13.421Z` the corrected harness completed all 15 scenarios, exit code zero. This supersedes the earlier incomplete run. It retained the same database/storage/identities across the isolated Panel process restart and exercised the real Dashboard/Panel HTTP routes, real Python transfer worker, real local PostgreSQL and real FFmpeg processor with a silent synthetic clip.

Passed: repeatable migrations; Flow authentication/setup; automatic project enrollment and consent; directory membership sync; mandatory local Panel approval; durable consent after later login challenges; exact-asset transfer; authoritative registration; no-duplicate reconciliation; manual 128-name metadata Apply/sync with caption and description; existing custom-group mapping preserving independent assignments; preservation of manual Panel edits; processor readiness mirrored through normal dashboard queue polling; resumable local-file upload with separate identity; connected-application revocation and rejection of a spoofed approval URL. Evidence: ignored `.runtime/audit-results.json`, HTTP log and committed audit harness. The run predates the unpublished source-ID resolver and repair migration, which have separate tests and release gates.
