# Processing and metadata audit — 2026-12-23

## Transfer state

Registration completes the transfer of media into Media Panel. Processing and metadata synchronization are separate work that can continue afterward. The default Transfers view now shows the outstanding transfer queue. Transferred media stays accessible through the Transferred and All transfers filters instead of inflating the queue badge. Overview separates registered transfers from queued downloads.

Previously, processing-only jobs were released back to `queued`. A replacement runner then attempted an `uploaded` checkpoint, which the API correctly rejected because the stored stage was already `registered` or `processing`. Resumption now skips those earlier checkpoints, retains the immutable upload identity, and still obtains authoritative receipts before completion.

Successful Jobs, Overview and worker work-state reads schedule a small processing-observer batch with Next.js `after`. The response does not await provider requests, and the observer never dispatches a GitHub runner. It atomically reserves at most eight due observations, throttled to once per asset per 30 seconds across hosts. Existing finite runners remain a recovery path. A suspended host with no requests cannot independently run this observer.

The observer checks installation, work, asset, upload, generation, object key, checksum and media ID. An optimistic update rejects racing claims, resets and metadata edits. Ready media becomes completed only after the applicable metadata version was synchronized (or no metadata was requested). Ready media with pending metadata is represented as final synchronization, not processing. A small allowlist of historical generic worker failures can recover from an exact ready receipt. Approval failures, manual pauses/cancellation and identity mismatches are not automatically overridden. Remote failures leave stored state intact. No objects, media, repositories or registrations are deleted or recreated.

## Metadata

- Full cast stays distinct from the provider identity graph. Verified alias-to-DMM-ID mappings now join the existing person rather than duplicating that credit. Conflicting identities remain reviewable; matching display names alone do not merge database identities.
- A movie's displayed performers combine provider rows only when its full-cast record explicitly maps their source IDs to one person. All provider rows remain accessible in the identity view. Repeated aliases and the displayed name are removed from the aliases presentation.
- JavTrailers profile enrichment used to stop after the third credit. It now also checks later credits missing an English name, within a limit of 16 profile requests per movie. Cast beyond this request budget is retained with its source spelling; it is not dropped or guessed.
- Long source titles produce a display excerpt of at most 120 characters. The full provider title remains available, explicitly labelled as the source of the excerpt. A separately supplied synopsis/caption stays separate. When no synopsis exists, the source title text can supply the description with the title's provenance. This is a source excerpt, not an asserted alternate official title or generated translation.
- Pipeline format 5 allows automatic records to refresh. A migration queues older automatically managed/reference-only records without overwriting manual approvals or stealing live lookup claims. Maintenance retries eligible older automatic review/approved records after their backoff, including lookups that finished on an older runner during the upgrade. Older runner results cannot replace a newer format-5 record.

One credited performer is not proof of incomplete parsing: many source catalogs credit only a lead actress. The application can retain and combine all supplied credits, including male performers, but cannot establish uncredited participants or promise English names that the sources do not publish.

## Repository and platform review

Reviewed local source checkouts of [Javinizer Go](https://github.com/javinizer/javinizer-go), [JavSP](https://github.com/Yuukiy/JavSP), and [AV Data Capture](https://github.com/hejianjun/AV_Data_Capture), and the web source of [JavScraper's JavDB adapter](https://github.com/JavScraper/Emby.Plugins.JavScraper/blob/master/Emby.Plugins.JavScraper/Scrapers/JavDB.cs). Relevant comparisons included per-field aggregation, DMM identities versus names, alias handling, actor-list selectors, exact release matching and separate description fields. Javinizer's additional adapters include DMM, Jav321, XCity and AVEntertainment; a listed adapter does not establish usable English data for these three catalog codes. JavStash requires an authenticated API configuration. No new provider was added merely to inflate the provider count, and GPL source was not copied into this change.

Read-only local live checks attempted the existing R18.dev, LibreDMM, JavLibrary, JavDB and JavBus adapters for `JUR-944`, `NACT-231` and `SSIS-001`. JavTrailers depends on a verified content-ID chain from LibreDMM and could not be checked without it. Results on this machine: 11 timeouts, three JavLibrary HTTP 403 responses, and an R18.dev HTTP 404 for NACT-231. There were zero verified live records; three dependent JavTrailers lookups lacked prerequisites. These results must not be presented as complete cast/title verification. No access challenges were bypassed. Tests remain useful for parser correctness but do not establish provider availability from deployed Actions runners.

## Local verification

- 105 offline worker/parser tests passed, including resumption without backwards checkpoints, verified alias merging, disjoint/male cast, conflicting identities, the 16-profile budget, title/description/caption separation and 128-name limits.
- Seven real-PostgreSQL transfer/progress checks passed, including wrong-asset rejection, stale-generation fencing, metadata pending after processing, generic historical failure recovery and remote outage behavior.
- Fourteen real-PostgreSQL library checks passed, including one displayed credit with multiple preserved provider identities.
- Twenty real-PostgreSQL metadata synchronization checks passed, including newer-format protection, exact-asset acknowledgments, races and manual edits.
- Twenty-six additional jobs API regression checks passed.
- Production build passed against disposable PostgreSQL, including both new migrations. Full TypeScript checking and scoped ESLint passed.
- Browser checks passed for all eight views in populated/empty desktop and mobile states and dark desktop states. Completed transfers were absent from the default queue and visible after selecting Transferred. Authentication/error states, navigation, responsive table widths and transfer-source switching also passed. The real site-browser workflow passed pagination/cursor selection retention, source switching, failed-request recovery, exact-asset bulk transfer and duplicate-submission checks.

All database fixtures were disposable loopback clusters. This checkout has no production environment file. No production database or authenticated production workspace was inspected or repaired by these local checks. Existing deployed jobs require the new code/migrations to be deployed and an observer read or runner cycle before their stored state can refresh.
