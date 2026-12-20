# Nileframe Flow

## Verified integration boundaries

The control panel is a new project. It does not replace UAV Downloader's desktop applications or Nileframe's existing processing pipeline.

- `nileframe-dashboard` is the identity and connection hub. Its existing directory exposes linked panels, but desktop authorization accepts only loopback callbacks. Registered OAuth applications will provide the universal web/server connection.
- `media-panel` already has resumable upload jobs, signed multipart parts, completion, registration, a metadata editor, and processor dispatch. The existing endpoints require a verified desktop browser session; automation needs explicitly scoped delegated authorization. Registration and processing remain owned by Media Panel.
- Drive's `github-worker-setup.ts` detects an existing compatible repository or creates a fork, synchronizes only worker files, enables Actions, and verifies the result. Its orchestrator records dispatch intents and workers claim leased jobs with generation/claim fencing and heartbeats. These patterns will be adapted; existing Drive resources and credentials are independent.
- UAV Downloader provides headless per-site resolvers and downloads. The worker uses a pinned source revision and UTF-8 mode; it does not import the desktop UI as its job controller.
- DoctorD1501/JAVMovieScraper is a GPL-2.0 Java Swing application whose inspected default-branch commit is `2099948d716a61166bd4a4ae0bfffc43b4e77f18` (2020-08-24). Its field/source amalgamation model is useful reference material, but the project is not a current hosted metadata API. Its implementation will not be copied into an independently licensed worker.

## Deployment

1. A statically exported Next.js interface runs on Cloudflare Pages.
2. A Cloudflare API Worker owns sessions, application configuration, job state, schedules, account/repository provisioning, and dispatch. The API uses DATABASE_URL to connect directly to PostgreSQL. A dedicated Flow database retains the authoritative job and media catalogue across runner lifetimes.
3. GitHub Actions runner jobs perform bounded scans, metadata lookup, downloads, and uploads. GitHub-hosted jobs have finite execution windows and temporary disks. Runner labels are configurable, and the same worker can run on self-hosted GitHub runners. GitHub service terms and account limits apply.
4. Large video bytes move from source to runner to the destination panel's signed storage URLs. They do not pass through Pages or an API request body.
5. Media Panel owns final registration, thumbnails, preview/transcode processing, playback, and publication. Automation records the returned upload job, object, media, and processing identifiers.

## Universal Nileframe connection

An administrator registers a confidential application with a name, exact callback URLs, and allowed scopes. The application is configured with the dashboard origin, Client ID, and Client Secret. Authorization Code with S256 PKCE sends the user to Nileframe to sign in and approve scopes and specific linked panels. Only that application's server holds its secret and refresh token. Users can revoke individual grants; administrators can disable applications or rotate credentials. Existing desktop authorization stays separate.

Panel discovery must never imply permission to upload. Every destination rechecks its current local user, enabled state, granted scope, and upload/edit capabilities. Panel MFA and verification requirements must be preserved.

## Durable work

`discovered -> metadata_pending -> review_required/ready -> downloading -> uploading -> registering -> processing -> complete`

Failures retain their stage and identifiers. Each claim has a lease and unique claim token. A stale worker cannot heartbeat, finish, or publish a replacement worker's claim. Start/stop and job cancellation are stored server-side and are honored by workers. Upload completion and registration use a stable idempotency key; a retry reconciles the existing destination before creating another upload. Watcher cursors and discovered source IDs are durable. A watcher never depends on one infinitely running Actions job.

## Metadata

Store a canonical reference code separately from source URLs and downloaded filename. Keep source IDs, alternate codes, language, original and display title, performers and aliases, studio/label, director, dates, duration, tags/categories, poster references, and per-field provenance. Matching requires a normalized exact code or an explicit source identifier; conflicting results enter review. Manual corrections are protected from later automatic refresh. Unknown fields stay unknown. Source availability, reference matching, and metadata completeness are distinct statuses.

The upload maps the canonical reference code, title, performers, studio, tags, categories, and other supported fields into Media Panel's metadata contract and retains the full source record in Automation. A processing failure must not trigger a duplicate upload.

## Local verification

Use disposable databases and fixture providers for authorization, claims, worker restart, upload reconciliation, and metadata conflict tests. Live destination credentials are supplied through application setup. Do not reuse the existing desktop queue, download folder, or running jobs as development fixtures.
