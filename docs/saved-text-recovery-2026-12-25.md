# Saved source text recovery

Saved source text can repair missing English narrative fields without another catalog request. This follows the actual URAD-056 synopsis gap; IPTD-318's formerly masked title was subsequently repaired by the Jav321 release, so current hint extraction correctly excludes it.

- Claims include at most three exact-reference hints, each bounded to 1000 UTF-16 characters, with a 12KB UTF-8 aggregate limit. Source field, known HTTPS provider host, date, language and SHA-256 are validated. Manual empty fields and already-present English text are preserved.
- The worker rechecks hashes and provenance and never requests the hint URL. Existing verified name hints protect translations without adding cast members. Translation remains marked as machine-generated evidence rather than human verification.
- Migration 0034 adds the `saved-text` task scope and a per-job source digest/watermark. Maintenance queues one finite generation per source digest, skips active or review work, respects automation opt-out and preserves all transfer identity/stage fields. An exhausted unchanged digest cannot reset its attempt budget on polling.
- Temporary translation failures return bounded retryable errors instead of an empty review candidate. Invalid translated text does not become invented metadata.
- Source-backed native narrative values and censored titles may be repaired; existing English, manual values and cast identity remain protected.

Validation: 182 Python tests passed. The final combined PostgreSQL run passed all 124 tests at `.runtime/pg-audit-c10936e0-1b13-4bbb-8d37-c15f44d7dde4`, including the native-narrative merge regression, exact claim evidence, finite concurrent scheduling and explicit opt-out.

The E: scratch drive disappeared. Offline build junctions were preserved under `.runtime/next-offline-junction-*` and `.runtime/panel-next-offline-*`, then replaced with local directories. The final production build passed with all 34 migrations and TypeScript checking. The rebuilt local HTTP fixture passed all 16 scenarios at `2026-12-25T10:42:36.712Z`, including saved-text recovery on the same media identity with unchanged upload count, processing, deletion and revocation. The subsequent native-narrative correction is covered by the final database suite and build. Deployment verification remains pending at this checkpoint.

Missing source facts remain open. There is no saved synopsis for FSET-335 or MNT-010 in the audited sources, and this recovery path does not synthesize one or invent uncredited cast.
