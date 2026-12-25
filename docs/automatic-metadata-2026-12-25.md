# Automatic metadata collection and synchronization

The December 25 instruction supersedes mandatory approval: collect missing metadata and synchronize a single verified, exact-code result automatically. Review/Apply remains available for corrections and after an explicit automation opt-out.

## Behavior

- Migration 0031 enables automation once for this installation and future factory resets. A later explicit opt-out is preserved.
- Missing and never-requested tasks are queued in bounded batches. Completed/no-match lookups are not reset merely because a page loads.
- Saved current verified review candidates are promoted without another source lookup. Ambiguous, stale, mismatched or unverified candidates cannot silently replace media fields.
- Manual fields, omitted previous descriptions, exact asset/upload/media identity, version checks and Panel conflicts are preserved. Manual approval and automatic promotion use the same task-before-job lock order.
- Fair bounded scans prevent an unresolved group of records from starving older valid records.
- Source-backed missing English text, deferred credited-name resolution and censored source titles receive at most three total lookup attempts, with at least hourly spacing for these follow-ups. Repaired gaps cancel stale timers. Missing optional series/director fields alone never request another runner.
- Scheduled worker probes can wake due work without an open browser. Existing per-account admission limits still apply.

## Evidence

The combined PostgreSQL regression run passed 97 tests with zero failures, covering jobs/API, exact metadata synchronization, preferences/upgrade, automatic promotion, concurrent manual edits and deferred retry/fairness. Artifact: `E:/nf-test-2657f/flow-slots-db545a4b-bf37-4a8b-87f2-1358e758d88e/test.log`.

Full TypeScript checking passed. Scoped production/new-test lint passed. The legacy jobs test file retains 28 existing `no-explicit-any` lint errors; this change introduces no new `any` annotations.

The production build passed at 03:28:55 UTC. The 16-scenario three-service HTTP audit passed at 03:31:27 UTC, including automatic exact-code synchronization without Apply or another upload, the optional opt-out review path, full cast, manual edits, processor readiness, deletion receipts and revocation. Evidence: `.runtime/latest-test-build.status.json`, `.runtime/latest-http-system.status.json`, `.runtime/audit-results.json`.

Deployment/live media verification is still pending at this checkpoint. Local tests do not prove that production media has changed. Provider omissions remain explicit; no minimum cast count is fabricated.
