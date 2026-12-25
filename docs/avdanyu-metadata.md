# Finite AVDanyu supplemental metadata

AVDanyu work uses the private `avdanyu` provider scope and existing `scoped_*`
task states. Migration 0036 adds that scope to the database allowlist without
changing existing tasks. Workers advertise `avdanyu` in
`X-Flow-Metadata-Scopes`; older workers cannot claim or submit its work. Scoped
claims carry `lookupProviders: ['avdanyu']`. Scoped results must identify their
candidate provider as `avdanyu`. Provenance verification permits only HTTPS
`avdanyuwiki.com` and `www.avdanyuwiki.com`, without credentials or custom ports.

Claims also carry `contentIdentity`, either null or the exact object
`{provider:'r18dev', referenceCode, contentId, sourceUrl, fetchedAt}`. The identity
comes from saved field provenance for the exact normalized reference code,
attached to a field actually present in the saved patch. Its source must be an
approved HTTPS R18 host with the path
`/videos/vod/movies/detail/-/combined=<contentId>/json`, no query or fragment, and
a valid nonfuture timestamp. Conflicting saved content IDs fail closed. Product
prefixes, padded numbers and arbitrary saved project fields never establish the
content identity.

Maintenance queues one finite supplemental generation for each policy revision
and exact reference/content-ID/source-URL identity. The SHA-256 marker excludes
`fetchedAt`: refreshing proof for the same source cannot renew attempts. A
different proved content identity can start another generation. A separate
checked timestamp advances the bounded scan past records without usable proof.
Each maintenance pass scans at most 25 records; the helper accepts an explicit
limit capped at 50. Queueing performs database work only.

Automatic fetching must be enabled. Eligible media has completed registration,
a media ID, a saved automatic record, and equal saved/synced metadata versions
with synced or partial status. Cast counts do not restrict eligibility. Manual
review, active lookups, paused/cancelled/deleted media, and conflicts are excluded.
Queueing uses task/job locks and compares the exact saved metadata, version and
reference before atomically setting the marker and queueing. AVDanyu claims and
approval paths recheck user controls and registration state. A late manual edit,
pause, deletion, conflict or disabled preference cannot be overwritten by an
automatic callback or subsequent candidate reconciliation.

The shared identity hash also binds the queued generation at claim, callback and
reconciliation. A claim whose current proved CID/source differs from its queued
marker settles without returning lookup work. Candidate `projectData.contentId`
must equal the current proved CID and its marker must still match. Stale work
settles as terminal no-match, allowing one generation for the new proved identity.
Settlement and promotion compare the exact metadata, version, reference and
queued marker under the locks; a racing edit cannot authorize or settle work
against an obsolete snapshot.

Existing bounded retry rules allow only temporary failures such as timeouts,
HTTP 429 and HTTP 5xx, with at most three attempts. HTTP 403 is terminal for that
generation. A successful AVDanyu task is excluded from the deferred language
scheduler, so unresolved native credits cannot refill its attempt budget.

The existing supplemental merge preserves authored/current fields and raw cast
evidence. A nonempty all-Latin performers subset remains usable when the source
also flags untranslated performers. Native names stay in project evidence.
Existing profile identity gates apply when adding names beside an existing cast;
initial source-proved English credits can fill an empty performer list under the
existing supplemental policy. This change does not infer global person identity
from a release-local credit.

Source availability is a separate runtime outcome. The local source returned
HTTP 403 during investigation; tests use fixtures and disposable PostgreSQL.
Managed-runner availability and whether any additional English names are found
must be verified after authorized publication. This document makes no production
fetch or successful enrichment claim.

## Local backend validation

The six-file disposable PostgreSQL regression run passed 65 tests on 2026-12-25:
content identity, AVDanyu queue/API, rolling scopes, automatic merge/approval,
deferred retry and retry policy. Coverage includes 0/1/128 saved performers,
concurrent queueing, stale-snapshot rejection, fair bounded scans, unchanged
identity budgets after timestamp refresh, new proved identity generations,
legacy migration preservation, old-worker fencing, terminal 403, bounded 503,
late user-control changes, stale CID rejection before and after claim, queued
marker races, current-CID reconciliation and English-subset/raw-credit preservation. Full
TypeScript and scoped ESLint passed. Combined build, repository gates,
publication and managed-runner observation remain separate release checks.

## Combined release gate

The final combined production build passed with all36 migrations. The complete repository test run passed380 tests, zero failures (.runtime/pg-audit-3a82b05d-b3dd-4cab-a53c-891f848b4504). The final worker passed232 Python tests and generated-source equality checks. Library projection passed19 PostgreSQL tests. Rendered React checks passed source links, hostile-host rejection, unresolved-only entries and separation of unnamed source markers from named people. These counts overlap and are not summed as independent coverage.

Named credits survive mixed named/anonymous rows. Anonymous source markers remain in top-level and provider evidence and set an uncertainty flag; they never become performer names or establish a count of missing people. Actual managed-runner HTTP results and post-lookup cast counts remain unverified at publication time.
