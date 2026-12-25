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

## Further acceptance checks

- Compiled Library browser audit passed at 03:39:48 UTC: desktop/mobile, 32-person cast, all tags, combined filters/URL/reset, empty search, exact asset Trace and no overflow.
- Browsing-runner browser audit passed at 03:41:10 UTC: manual start, duplicate-start prevention, running GitHub identity, cached selection through failures, capacity messages, retry recovery and mobile width.
- Live public checks returned homepage 200, health 200 and unauthenticated jobs 401. These do not prove authenticated page performance.
- Read-only Panel comparison again matched all eleven exact asset/upload/media bindings and found processing ready. Existing technical `LTX Crack` tags remain on older records. This is a real outstanding data-cleanup item, distinct from the five saved pending metadata candidates; do not claim the full metadata goal complete.

## Live automatic-sync confirmation

At approximately 03:45 UTC, all five pending saved results were automatically promoted and synchronized. All eleven Flow metadata versions match their synchronized versions. All four admitted worker runs (`51719133751`, `51719137093`, `51719140512`, `51719143738`) completed successfully. A subsequent read-only Panel audit matched all eleven exact identities and confirmed MNT-010's two-name cast and KIBD-016's eleven-name cast plus its English description. No per-record Apply operation was used for those five results.

Missing source fields remain separate: JPDRS-1665 has no verified credited cast in checked records; FSET-335 and MNT-010 still lack source descriptions; URAD-056 has a source-backed pending English synopsis; IPTD-318 has a censored source title scheduled for bounded repair. Additional exact-release source research remains open.

## Existing technical-tag cleanup follow-up

The follow-up adds a fair bounded scan over saved registered metadata, using exact-release verified tag provenance. It creates a normal metadata version/request ID and preserves all file identity and processing fields. It neither resets lookup tasks nor creates provider demand. Manual or missing-provenance tag fields remain untouched; original provider evidence is retained alongside excluded-tag reasons. Automatic merges also reject returning technical tags from older runner results.

Combined PostgreSQL regressions passed 105 tests (`E:/nf-test-2657f/flow-slots-41557c1c-1353-4800-b3d7-33473a0296c2/test.log`); the production build passed at 03:48:10 UTC. All 16 extended HTTP scenarios passed, including saved technical-tag cleanup through normal maintenance and the real worker, with the same exact media ID and unchanged upload count. Release verification is pending at this checkpoint.

Live follow-up: `11014b8` deployment `8835948143` succeeded and migration 0032 was verified. Normal maintenance advanced JUR-944 and NACT-231 to metadata version 13; both synchronized versions are now 13. The subsequent read-only exact-media Panel audit confirms `LTX Crack` was removed from both while content tags remain, with the same asset/upload/media identities. No provider lookup task was reset for this correction.

Additional provider work remains local: Jav321 exact detail parsing passed the Python suite (176 tests). Real public requests confirmed MNT-010's two native cast credits and JPDRS-1665's series; recommendation panels are excluded. A one-time provider-scoped backfill and combined release validation are still being implemented, so these new provider fields are not claimed as deployed.
