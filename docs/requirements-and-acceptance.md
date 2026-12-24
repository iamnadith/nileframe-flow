# Consolidated requirements and acceptance archive

This records the user's requested end state. Passing a local check is not a claim of live completion. The active goal remains open until the unfinished items below are verified.

## Immediate reliability release

- Recover database socket failures and poisoned pools; preserve SQL errors and roll back uncertain transactions. Local PostgreSQL fault-injection checks pass. Never replay writes or OAuth exchanges. Named read-only page requests may retry once after a fast connection interruption.
- Stop metadata loops after a matching record or review decision. Only identified temporary failures receive delayed retries, with three total attempts. Future, exhausted, paused and completed lookup states must not create Actions demand.
- Keep transferred files separate from processing and metadata follow-up. Preserve exact asset, upload, media, object and generation bindings and subsequent manual edits.
- Remove explicit technical/retail tag labels, including 4K, Hi-Def and DOD, from automatic genre tags. Preserve unknown/content labels, original evidence and manual edits. An older runner must not restore a retired tag policy.
- Partial provider availability belongs in collapsed diagnostics when a matching record exists. Missing/conflicting fields and total lookup failure remain actionable.

## Metadata workflow redesign — pending

- Reference code first in a media list; clear title, coverage and synchronization states.
- Deliberate per-media and selected-media Fetch actions; no recurring fetching merely because optional fields are unavailable.
- Collect sources, normalize identities and tags, compare field evidence, review proposed values, then apply/synchronize to the exact media.
- Distinct English title and description/caption. Show published versus machine-translated provenance and unresolved fields honestly.
- Preserve every credited performer, including men and ensembles. Tests cover 32 and 128 credited performers, ambiguous homonyms and additional unresolved credits. Media Panel accepts 128 names; larger lists must remain complete in evidence and require review rather than silently sending a truncated list.

## Library redesign — pending

- Video-first list with exact asset rows; do not mix people, studios and source entities into the default results.
- Search and combined filters for tags, performers, studios, year, destination and status; clear/reset filters, bounded pagination and responsive layouts without horizontal scrolling.
- Reuse canonical matching tags across media. Preserve source provenance and keep unrelated performers with identical names separate.
- Retain release details, full cast, source evidence and exact-media tracing.

## Existing system invariants to preserve and audit

- Normal Next.js/pnpm deployment, PostgreSQL/Supabase transaction pooling, verified TLS and build-time migrations; no Wrangler/Hyperdrive requirement.
- GitHub OAuth App account connection and safe refresh, owned repository reuse/rename detection, multiple accounts with one-to-five workers per account, demand-based dispatch and finite six-hour replacement.
- One reusable browsing runner with the configured idle window; manual watcher start/stop and onward discovery behavior; downloads and uploads execute in runners.
- Universal Dashboard connectivity configured by domain, selected/all panel access, durable panel consent until revoked, current token/permission checks, exact upload registration and Media Panel-owned processing.
- Do not delete unrelated repositories, change unrelated interfaces or overwrite the concurrent Media Panel session's work.

## Evidence and outstanding verification

The three actual references are JUR-944, NACT-231 and ROE-503. A live audit on 2026-12-24 confirmed completed jobs, matching synchronized metadata versions, registered ready Media Panel records, distinct English titles/descriptions and the newly credited cast. This does not prove every optional field is available. Later tag cleanup and UI changes still require deployment verification.

Local evidence includes database recovery, Actions demand, metadata/receipt fencing, large-cast, tag-policy and browser regression logs in ignored runtime artifacts. The expanded three-service sample audit passed migration/setup/enrollment but stalled at its local Media Panel startup; it is not counted as a completed transfer audit. Keep local, pushed, deployed and live behavior distinct in release reports.
