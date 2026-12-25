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

Commit `91165f7` deployed successfully (GitHub deployment `8835694674`), and migration 0031 was verified in the live database. A read-only preflight confirmed all five pending saved candidates are current, verified and mergeable; MNT-010 contains two credited names and KIBD-016 contains eleven. Their `auto_checked_at=0` shows no maintenance scan since deployment at that checkpoint. Final production synchronization remains unverified until the normal authenticated workspace wake-up or scheduled runner executes.

The compiled Metadata page browser audit passed at 03:37:53 UTC: desktop/mobile review, automation preference, selected-only explicit refresh, source diagnostics, preserved unsaved edits and stale-approval guards. Its first attempt stopped at an outdated checkbox label; only the test selector/text changed before the successful rerun.

Local tests and a successful deployment do not prove that production media has changed. Provider omissions remain explicit; no minimum cast count is fabricated.
