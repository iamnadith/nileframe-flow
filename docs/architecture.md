# Nileframe Flow

## Verified integration boundaries

The control panel is a new project. It does not replace UAV Downloader's desktop applications or Nileframe's existing processing pipeline.

- Dashboard provides account authorization and live panel membership through scoped OAuth grants.
- Media Panel provides signed uploads, registration, processing and revision-checked metadata updates.
- Drive's `github-worker-setup.ts` detects an existing compatible repository or creates a fork, synchronizes only worker files, enables Actions, and verifies the result. Its orchestrator records dispatch intents and workers claim leased jobs with generation/claim fencing and heartbeats. These patterns will be adapted; existing Drive resources and credentials are independent.
- UAV Downloader provides headless per-site resolvers and downloads. The worker uses a pinned source revision and UTF-8 mode; it does not import the desktop UI as its job controller.
- DoctorD1501/JAVMovieScraper is a GPL-2.0 Java Swing application whose inspected default-branch commit is `2099948d716a61166bd4a4ae0bfffc43b4e77f18` (2020-08-24). Its field/source amalgamation model is useful reference material, but the project is not a current hosted metadata API. Its implementation will not be copied into an independently licensed worker.

## Deployment

1. Next.js serves both the interface and the Node API routes. The build migrates PostgreSQL before compiling.
2. The API owns sessions, connections, job state, schedules, account provisioning and dispatch. Supabase transaction mode works without session state or prepared statements.
3. See [GitHub orchestration](github-workers.md) for the worker lifecycle and hosting restrictions.
4. Large video bytes move from source to runner to the destination panel's signed storage URLs. They do not pass through Next.js or an API request body.
5. Media Panel owns final registration, thumbnails, preview/transcode processing, playback, and publication. Automation records the returned upload job, object, media, and processing identifiers.

## Universal Nileframe connection

Flow discovers the Dashboard through NILEFRAME_DASHBOARD_URL, enrolls automatically and sends the user to Dashboard consent with a session-bound PKCE challenge. The user grants selected panels or all eligible panels. Changing the Dashboard origin requires fresh consent.

Panel discovery must never imply permission to upload. Every destination rechecks its current local user, enabled state, granted scope, and upload/edit capabilities. Panel MFA and verification requirements must be preserved.

## Durable work

`discovered -> metadata_pending -> review_required/ready -> downloading -> uploading -> registering -> processing -> complete`

Failures retain their stage and identifiers. Each claim has a lease and unique claim token. A stale worker cannot heartbeat, finish, or publish a replacement worker's claim. Start/stop and job cancellation are stored server-side and are honored by workers. Upload completion and registration use a stable idempotency key; a retry reconciles the existing destination before creating another upload. Watcher cursors and discovered source IDs are durable. A watcher never depends on one infinitely running Actions job.

## Metadata

Store a canonical reference code separately from source URLs and downloaded filename. Keep source IDs, alternate codes, language, original and display title, performers and aliases, studio/label, director, dates, duration, tags/categories, poster references, and per-field provenance. Matching requires a normalized exact code or an explicit source identifier; conflicting results enter review. Manual corrections are protected from later automatic refresh. Unknown fields stay unknown. Source availability, reference matching, and metadata completeness are distinct statuses.

The upload maps the canonical reference code, title, performers, studio, tags, categories, and other supported fields into Media Panel's metadata contract and retains the full source record in Automation. A processing failure must not trigger a duplicate upload.

## Local verification

Use disposable databases and fixture providers for authorization, claims, worker restart, upload reconciliation, and metadata conflict tests. Live destination credentials are supplied through application setup. Do not reuse the existing desktop queue, download folder, or running jobs as development fixtures.
