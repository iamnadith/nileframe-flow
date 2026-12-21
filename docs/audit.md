# Local integration audit

This test runs on Windows with three sibling repositories and the UAV Python environment. Use a disposable detached worktree for the Media Panel fixture. The harness writes a minimal layout and a schema initialization route in that worktree. Never point it at a normal checkout or deploy that fixture.

## Requirements

- A current Node 22 release, pnpm, Git, the three Nileframe repositories and a Windows Python environment with the UAV dependencies at ../UAV-Downloader/.venv/Scripts/python.exe.
- The Dashboard OAuth and Media Panel integration changes must be present. The initial audit used Dashboard base 8b7d72d and Media Panel base 3c823f4 with the local integration changes. The Flow repository alone does not install either companion service.
- Build the Dashboard standalone server and Media Panel backend processor. Install Media Panel dependencies with the ffmpeg and ffprobe binaries available. Keep the audit worktree free of .env files.
- FLOW_PG_BIN may point to a local directory containing initdb, postgres and pg_ctl. The commands below install a disposable PostgreSQL distribution instead. Set FLOW_AUDIT_CACHE to an existing folder on a drive with free space to move the database and downloads there.

Run these commands in PowerShell from Flow after preparing the sibling projects. Only create the worktree and junction once.

~~~powershell
pnpm install --frozen-lockfile
pnpm --dir ../nileframe-dashboard build
pnpm --dir ../media-panel/workers/backend-processor build
New-Item -ItemType Directory -Force .runtime
git -C ../media-panel worktree add --detach ../nileframe-flow/.runtime/media-panel HEAD
New-Item -ItemType Junction -Path .runtime/media-panel/node_modules -Target (Resolve-Path ../media-panel/node_modules).Path
npm install --prefix .runtime/pg-tools --ignore-scripts --no-audit --no-fund @embedded-postgres/windows-x64@17.12.0-beta.19
node tools/generate-worker.mjs
node tools/audit-local.mjs --test-build
node tools/audit-local.mjs --test-api
node tools/audit-local.mjs --test-migrations
node tools/audit-local.mjs --test-library
node tools/audit-local.mjs --test-pool
node tools/audit-local.mjs --test-progress
node tools/audit-local.mjs --test-metadata-sync
node tools/audit-local.mjs --test-database
pnpm exec tsx --test test/upload-client.test.ts
node tools/audit-local.mjs --test-metadata-ui
node tools/audit-local.mjs --test-panel-access-ui
node tools/audit-local.mjs --test-worker-removal
node tools/audit-local.mjs --test-site-browser
node tools/audit-local.mjs --test-browse-runner-ui
node tools/audit-local.mjs --test-auth-recovery-ui
node tools/audit-local.mjs --keep
~~~

The harness creates separate PostgreSQL databases for Dashboard, Media Panel and Flow. It runs the Flow migration twice before serving the API. The --test-api option runs the API suite alone on an isolated local PostgreSQL cluster.

The --test-worker-removal option runs a lightweight Next.js browser fixture on a fresh PostgreSQL database. Build Flow first and install the browser test dependencies described below. It checks confirmation cancellation, failure recovery, deleting only the selected account, and runner credential revocation without connecting to GitHub.

The sample preview uses http://127.0.0.1:8795 and the fixture-only administrator operator with password local-sample-password-only. Never use these credentials in another environment. The console prints the other two loopback URLs. The local test seeds verified sample sessions, performs consent through the real forms, and uses short-lived credentials. The test invokes finite workers during the scenarios. It does not run ongoing workers after the audit. Stop with Ctrl+C. Omitting --keep shuts down after testing. The report appears in .runtime/audit-results.json.

## Scope

The worker downloads a generated H.264 sample over loopback. The test compares the stored bytes with the original, repeats a transfer after registration, checks one media row and no duplicate PUT, synchronizes editorial metadata twice around a manual edit, invokes the Media Panel processor, and verifies that Flow observes ready status. A separate manual upload tests superseded generations and distinct registrations of identical file bytes.

Storage uses a local Drive API simulator. No production storage, GitHub account, external metadata provider or video site is contacted for the transfer. GitHub provisioning tests use simulated API responses. The test checks post-registration recovery by replaying a job. It does not interrupt a live network response. The optional --full-layout flag uses the main Media Panel layout in place of the reduced test shell.

## Browser check

With the sample preview running and Chrome installed, run the following in another PowerShell window from the Flow root.

~~~powershell
npm install --prefix .runtime/browser-tests --ignore-scripts --no-audit --no-fund playwright-core@1.66.1
node tools/audit-browser.mjs
~~~

The browser check verifies login and sign-out, injects a 502 HTML overview response, checks navigation and simulates a failed worker sync and account refresh. It also uploads a fresh one-second generated file, confirms the stored title conflict is visible, and captures desktop and mobile screenshots under .runtime. This extra sample remains queued because the preview has no continuous runner.

The --test-site-browser fixture uses generated sample listing records rather than live source videos. It checks category/site menus, search, worker claim/result loading, selection across pages, oversized-page continuation, failed refresh recovery, exact per-asset bulk transfer identity, duplicate prevention, and desktop/mobile layouts. The Python tests separately exercise all five pinned provider adapters and strict metadata parsing.

The metadata library test exercises provider IDs, aliases, English display priority, exact asset/media associations, stale approvals, edited cast membership and concurrent indexing. The metadata UI test uses intercepted sample API responses for review drafts, missing English fields, actor/release links, original text and mobile layout. The panel access UI test holds and cancels consent requests, checks immutable input snapshots and verifies that unmounted or stale requests cannot queue transfers. The source browser test also verifies that panel consent preserves selections and resumes the original operation.

The full integration audit verifies that real Media Panel consent recovers a previously approval-blocked asset, then checks English metadata, actor identities and project data in both Flow and the exact registered Media Panel record. Live provider availability is checked separately with [the read-only metadata audit](metadata-providers.md).

The pool suite checks shared capacity, per-account limits, purpose isolation, two-file demand, delayed run visibility, retirement handoff, and browsing yielding to transfers when only one slot is configured. Progress tests check generation fencing, monotonic counters, retry reset, exact receipt bindings, and phase-aware display. Multipart client tests check acknowledged parts, stale generations, and transient telemetry failures. Database recovery tests hold real PostgreSQL locks and verify bounded failure, rollback, and recovery through a replacement pool. Browser recovery tests verify the one-hour browsing control and an authentication failure followed by Retry.
