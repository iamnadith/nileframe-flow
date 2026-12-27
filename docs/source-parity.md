# Reference project functionality and Flow acceptance register

Updated 2026-12-28. This compares the user's local `unofficial-api-for-hqporner` checkout with Flow. It supplements `current-goal.md`; a catalog entry, fixture, local source response or push is not proof of a successful hosted transfer. Current implementation is changing concurrently: function names below are more durable pointers than line numbers.

## Evidence boundaries

- Reference GUI: `preview.py`, `jos.py`, `jos.cjs`, `sites.cjs`.
- Reference public HQ SDK/CLI: `hqporner_api/api.py`, `hqporner_api/modules/locals.py` and README. Public SDK methods are distinguished from GUI controls and networking internals below.
- Flow implementation: `workers/flow-worker.py`, `src/lib/source-catalog.ts`, `src/server/browse.ts`, `src/components/site-browser.tsx`, and the source-details components/API supplied by the companion implementation.
- Local checks reported by the owning implementer: HQ returns 64 distinct category routes from 67 labels, 45 main-page cards, actual `/hdporn/2` pagination, category/search results with continuation, 360/720/1080 qualities, and a bounded 16,104-byte 360p stream with temporary-file cleanup. Performer and Brazzers listings returned 45 rows each. These checks are local, not GitHub-runner upload receipts.
- Sixteen real Chrome fixture cases passed for Joy/Rex quality interaction, without external requests. They demonstrate browser interaction and capture isolation, not current source availability from GitHub.
- Canonical fork execution/root-duplicate cleanup was published in `4f72004`. Its live migration and the four reported transfers remain separate verification gates. No completed hosted transfer is asserted here.

## GUI feature matrix

| Source | Reference GUI surface | Flow implementation/evidence | Remaining acceptance gates |
| --- | --- | --- | --- |
| HQPorner | Home, search, categories, top all-time/week/month, pagination, thumbnails, duration, details, numeric resolution selection, local download | Independent HQ transport/parser; 64 category routes, 45-card main/category/search pages, actual second-page route, numeric variants and bounded local stream checked | Combined details UI/API build and browser audit; hosted browse/download/upload/registration; authoritative progress and metadata receipts |
| JOSPorn | Home, search, categories, popular/top-rated, pagination, thumbnails/duration, details, numeric resolution selection, browser download | Custom listing/category/search/page and direct-quality adapter; source-specific metadata branch added | Verify story-scoped cast, description and tags against actual pages; combined details audit; hosted transfer and watcher discovery receipts |
| JoysPorn | Home, search form, categories, popular/top-rated, next-page discovery, details, visible numeric choices and browser download | Existing listing/search/category paths; numeric interaction now enumerates visible choices, separates bootstrap capture and clicks the requested exact quality; source-specific metadata branch added | Live numeric option/selected-stream checks; detail-scope attribution; combined UI audit; hosted transfer and watcher evidence |
| RexPorn | Home, search, categories, popular/top-rated, pagination, details, visible numeric choices and browser download | Existing listing/category/search paths; public source metadata/display-font handling; revised numeric interaction passes local fixtures | GitHub source-page failures remain under live audit; verify selected stream instead of default URL; hosted transfer, exact receipt and watcher evidence |
| FullPorn | Home, search, categories, popular/top-rated, pagination, thumbnails/duration, details, explicit quality and browser download | Direct MP4 variants; detail-scoped credited cast/tags/studio; verified CDN redirect support added | Hosted full download and authoritative registration; preserve available publication/duration fields; combined details audit and watcher evidence |

All five sources share the Flow transfer lifecycle, persistent queue, destination selection and watcher framework. That shared implementation must still be exercised per source; it does not establish per-source runtime success automatically.

## Reference operation pointers

### GUI and HTTP routes

- `preview.py` page script: site switch, search, feed/category navigation, previous/next, poster cards, details modal and resolution selector. `openDetails` shows title, duration, published date, cast, tags, description and source link.
- HQ handlers in `preview.py`: `/api/categories`, `/api/list`, `/api/video`, `/image`, and POST `/api/download`.
- Other-site handlers in `jos.py`: `/api/categories`, `/api/list`, `/api/video`, `/image`, `/save`. Its stream forwards Range and terminates the curl child after disconnect. It is a browser file delivery path, not a durable registration workflow.
- `jos.cjs`: `run`, `listing`, `visit`, `acquire`; detail branch exposes `.story_description`, its explicitly labeled cast segment, story category links, publication text, duration and resolution URLs. Browser/context reuse is local to the helper process.
- `sites.cjs`: `run`; Joy search submits its public form, category/popular/rated navigation follows source links, and later pages use discovered continuation links. Joy/Rex numeric downloads click the visible `[data-c]` choice and capture its resulting media request.

### HQ public SDK and CLI, beyond the web GUI

`Client` in `hqporner_api/api.py` exposes `get_video`, `get_videos_by_actress`, `get_videos_by_category`, `search_videos`, `get_top_porn`, `get_all_categories`, `get_random_video`, and `get_brazzers_videos`.

- Actress and Brazzers listings have local Flow source checks; their public controls and end-to-end behavior still need combined acceptance.
- Random selection is being completed by the worker owner; do not treat it as verified here.
- There is no generic studio SDK method: Brazzers is a dedicated feed. A general studio browser would extend the reference, not reproduce an existing generic method.
- `Sort` exposes all-time/week/month. Neither the GUI nor those public methods expose arbitrary date ranges. README wording about sorting by views/rating/date is broader than the actual period parameter.
- `Video` source fields include title, cast, duration, publication date, tags, CDN source and direct qualities. README field claims are not evidence that every current page provides those values.
- CLI-only options include URL-file batch input, page count, actress/random modes, output directory, title-based filename control, download concurrency and quality aliases `best`, `half`, `worst` or numeric height. These are recorded gaps/options rather than assumed core GUI requirements. Flow's destination-panel workflow differs deliberately from saving into the reference GUI's local downloads folder.

### Library internals are separate from GUI parity

The reference's base networking package supplies caching, HTTP versions, concurrency, delays, bandwidth limits and additional transport configuration. Those are not all GUI controls. In particular, copying proxy, custom fingerprint or disabled-TLS settings is not required to reproduce the user-facing browse/download flow. Preserve TLS verification and explicit source access failures.

The reference GUI has no equivalent persistent application queue, explicit pause/retry controls, watcher system, multiple Panel destinations, registration receipts or metadata-sync lifecycle. Flow's additional functionality requires its own tests rather than being inferred from reference parity.

## Metadata and numeric-quality correctness

- [ ] Details are available before enqueue, with available title, description, credited cast, tags, source publication date, duration, source link and truthful quality options.
- [ ] JOS cast is extracted only from the story's explicit credit label; category tags are scoped to that story, not globally collected from recommended videos.
- [ ] Joy metadata uses a verified detail container or exact-video structured record. The reference's broad global cast selectors are not sufficient attribution evidence.
- [ ] Native/English names retain provenance and manual edits. Do not invent people to satisfy a minimum cast count.
- [ ] Source upload/publication dates are not mislabeled as studio release dates. Preserve raw date text if normalization is uncertain.
- [ ] Visible numeric options are collected even when the primary button immediately emits a default media request.
- [ ] Requested numeric/highest/lowest quality selects its matching visible callback. The earlier bootstrap URL cannot satisfy another requested height.
- [ ] Provider-default is advertised only when no numeric options exist and a genuine default request is available.
- [ ] Hidden/unrelated controls, duplicate labels, delayed controls, competing requests, cancellation and timeouts cannot select an unrelated stream.
- [ ] The server's accepted quality values and UI options agree; no visible option should fail solely because a later enum omits that height.
- [ ] Signed/ephemeral media URLs remain internal to streaming and are absent from public browse results, logs and durable source metadata.

## Runtime acceptance still required

- [ ] Run the combined build and browser audit for source details and the updated site targets.
- [ ] Verify browsing, search, real categories, thumbnails, continuation and selected-quality acquisition on a GitHub runner for each source.
- [ ] Verify complete downloaded bytes, upload acknowledgement, exact registration binding and separate processing/metadata states. A HEAD or short range response is insufficient.
- [ ] Resolve the four reported failed transfers without replacing asset/upload identity, unbounded retries or unrelated data changes.
- [ ] Exercise watcher start/stop, onward-from-today discovery, manual history, deduplication and missing-date behavior per source. HQ's today check caches the UTC-day result; validate the date boundary explicitly.
- [ ] Verify the managed fork runs `workers/flow-worker.py`, has no duplicate generated root script, synchronizes the complete upstream source before dispatch and preserves finite trust/capacity for prior runs.
- [ ] Record actual published SHA, live worker pin and resulting transfer/metadata receipts in the main evidence archive.

## Source provenance and licensing

The reference project declares AGPL-3.0-only. Its public methods and observed page structures informed this checklist. The Flow adapter is independently implemented using its existing parsing infrastructure and MIT-licensed transport dependencies; AGPL implementation code is not copied into Flow. This document records functional behavior and evidence boundaries, not a blanket claim of SDK or license equivalence.


## Local release-gate update - 2026-12-28

Superseding the pending local-build/details-audit entry above: the42-migration combined build and source-details browser audit passed, including exact URL evidence, responsive390/768/1366 layouts, cached quality reuse and no preview job mutation. The transfer/mapping browser audit also passed explicit preset creation/selection, draft preservation, one-shot discovery and global/configuration queue pagination. The16 visible-control chooser checks and179 worker tests passed. The remaining hosted full-file, upload and registration checkboxes stay open; no local range or fixture result closes them. Metadata presets explicitly select JAV release catalogs or exact source-page metadata. Only authored field/group mappings are exported.
