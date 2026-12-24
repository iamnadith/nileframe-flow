# Dashboard authorization, transferred media and description audit — 2026-12-24

## Verified live failure

The reconnected nadithpro GitHub account became ready and dispatched Actions runners. The destination requests then failed with HTTP 409 because the separate Nileframe Dashboard connection was already marked reauthorize (access expiry 00:16:39Z). This was not another GitHub 401 and not evidence that the saved Media Panel consent was revoked. The affected Media Panel reports all three registered videos ready.

The exact toast reported by the user came from the older browser implementation, removed in 3051cb6. Shared Flow page reads are local database reads; they do not check panel consent. Public Flow health, Dashboard discovery and Panel capabilities returned 200; network checks varied approximately0.6–2.2seconds. Two direct database audit connections also encountered a reset/timeout, so those probes alone cannot establish authenticated browser latency or a single infrastructure cause.

## Repairs

- Dashboard refresh preflight failures preserve authorization. Refresh uses a 60-second lease and ciphertext/generation CAS. Save a received replacement pair with bounded persistence retries and recognize a previously committed write. Concurrent reconnect/disconnect wins. Never blindly replay an ambiguous rotating refresh POST; genuinely lost responses still need interactive recovery.
- API errors distinguish dashboard_authorization_required from Media Panel consent. These jobs block with an actionable connection link. Migration 0019 reclassifies the matching legacy failures without changing asset/upload/media identities. A successful Dashboard callback or sync resumes only matching authorization-blocked jobs and wakes dispatch after the response.
- Registered transfers stay Transferred independently of metadata/processing follow-up attention. Uploaded bytes count once in overview. Processing failure remains visible; processing stage never implies Media ready. Registered media leaves the pending file-transfer queue.
- Reserve metadata lookup time for cast-profile resolution and English descriptions. Migration 0020 retries incomplete automatic v7 descriptions while protecting manual records and live claims.
- Shared page resources bind data and errors to their request path. Changing the selected resource hides the previous response immediately; refreshing the same resource retains known data through temporary failures.

## Runtime source checks

Updated finite public lookups returned title/description as distinct English fields for all three. JUR-944: Mio Kuon and Nick,215/572 characters. NACT-231: Rin Seo and Atsushi Hoshoda,246/488 characters, label and series still unavailable. ROE-503: Minami Nakajima and Hanjo Saji,162/548 characters, series unavailable. AVChecker succeeded during this run but previously returned mismatched/unavailable responses; strict reference-code checks are retained. No missing credits or metadata are invented. These checks did not write to production.

## Validation and release boundary

Passed 138 Python tests; 8 Dashboard refresh PostgreSQL tests; 4 connection recovery tests; 7 progress/processing tests; 26 API tests; 5 reset tests; 31 metadata synchronization tests; 10 migration tests; 3 transfer-state tests; scoped ESLint and production build. Browser checks cover all eight populated/empty desktop/mobile views, navigation and sidebar behavior, approval auto-resume/cancellation, and database-status failure followed by Retry recovery. Initial progress assertions were updated to the requested separation: processing failures require attention but do not undo a registered transfer.

Live metadata synchronization still requires the separate Dashboard connection to be restored. Existing objects and completed media must remain intact. Publishing alone does not prove new sync receipts; verify exact IDs and metadata revisions after authorization succeeds.
