# Three-service HTTP audit closeout

The isolated run finished at 2026-12-24T20:55:17Z (December 25 locally) with exit zero. All 16 scenarios passed. Its result record is `.runtime/audit-results.json`, timestamp `2026-12-24T20:55:11.581Z`. Earlier failed or interrupted attempts are not counted as passes.

The run used real disposable PostgreSQL databases, the compiled Flow application at `e79a89b`, Dashboard enrollment/consent endpoints, and a compiled Media Panel fixture containing the published `4a903297` identity allocator. The fixture artifact came from successful CI run `51664201089`. Panel fixture routes, minimal layout, explicit loopback permission and sample storage settings are test-only changes. This does not replace the unmodified Panel production-build evidence from CI `51627272633`.

Verified behavior:

- Repeat migrations without duplicate persisted versions; protected Flow setup and environment-based Dashboard discovery.
- Automatic project enrollment, real consent, selected account connection and verified Panel membership synchronization.
- Explicit Panel project approval; retained consent across a later sign-in challenge and an expired approval request.
- Exact-asset job creation, actual Python worker download/upload and authoritative Panel registration. A lost registration response reconciled without another media row or upload.
- Manual reference lookup and Apply gating, large cast and source evidence synchronization, exact media targeting, existing custom-group mappings and preservation of manual assignments/categories.
- Manual Panel title edits retained when later provider metadata conflicted.
- Actual video processing by the Panel processor and Flow completion reconciliation.
- Resumable manual upload using the same upload identity, with a separate registered media identity and no inherited group assignments.
- Exact authenticated deleted-media receipt, removal from active Flow tables and Metadata results, and preserved historical Trace.
- Connected-application inventory and explicit revocation winning over a spoofed approval URL.

The synthetic video contains no audio. External metadata providers, production storage, production GitHub dispatch and the deployed Panel are outside this fixture run. In particular, it does not validate the subsequent runner-slot implementation, and does not claim complete English metadata for every real title.

The Windows-only audit shutdown helper additionally passed two tests, including terminating its owned synthetic process tree while preserving an unrelated sentinel. It avoids this host's hanging WMI/taskkill path. Native media binaries are supplied locally when consuming the Linux fixture artifact; exact traced package versions are checked when restoring dependency links. The fixture refuses occupied fixed ports instead of terminating another application.

The Panel allocator is pushed at `4a903297f64c035103cd10449c716075a55ff792`. Both observed Coolify deployment records for that revision failed; the last read-only production check found the allocator absent. Live activation and its deployment error remain open. Preserve newer identity high-water marks/reservations during restores as documented in the Panel identity audit.


## Refreshed current-source run

The current compiled Flow source completed all sixteen scenarios again with exit zero at 2026-12-24T21:46:59Z, including the new metadata source/identity hint paths. The first attempt exposed an audit synchronization race: the startup scheduler could hold the short membership snapshot transaction, returning busy. The fixture now retries within 45 seconds, limits each request to the remaining deadline (at most 15 seconds), rejects other states, and requires the exact Dashboard member role/email verification before continuing. Busy alone never counts as success.

The refreshed run passed real transfer/registration, lost-response recovery, manual metadata Apply, groups/manual-edit preservation, actual processing completion, resumable local upload, exact deleted-media archival and consent revocation. This remains an isolated test fixture; it did not apply the private production repair plan or resolve the production legacy worker reservation.
