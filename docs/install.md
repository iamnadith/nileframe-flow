# Deploy Nileframe Flow

Flow is a single-operator Next.js application. It serves the UI and API together. The installation key authorizes one-time administrator creation. Use separate installations and databases for separate operators.

## Runtime

Use Node 22.9 or later and pnpm 10.20.0. Set the following seven server-side variables in your hosting provider or in a local .env.local copied from .env.example. Never prefix them with NEXT_PUBLIC.

| Variable | Value |
| --- | --- |
| DATABASE_URL | A dedicated PostgreSQL database or Supabase transaction-pooler URI |
| PUBLIC_ORIGIN | The canonical HTTPS Flow origin without a trailing slash |
| NILEFRAME_DASHBOARD_URL | The HTTPS origin of the central Dashboard |
| SETUP_KEY | A random one-time installation key, 24 to 256 characters |
| ENCRYPTION_KEY | 64 random hexadecimal characters. Back it up separately |
| GITHUB_CLIENT_ID | The GitHub OAuth App client ID |
| GITHUB_CLIENT_SECRET | The GitHub OAuth App client secret |

Run this twice for separate setup and encryption keys.

~~~sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
~~~

For [Supabase transaction mode](https://supabase.com/docs/guides/database/connecting-to-postgres), copy the transaction connection string from Connect. Use the exact region, project-qualified username, URL-encoded password and port 6543 from your project. Example format:

~~~text
postgresql://postgres.PROJECT_REF:ENCODED_PASSWORD@POOLER_HOST:6543/postgres
~~~

For standard Supabase pooler and direct database hostnames, Flow includes the [Supabase Root 2021 CA](https://supabase.com/docs/guides/platform/ssl-enforcement) and verifies the certificate chain and hostname during migrations and at runtime. No additional certificate variable is required. In Coolify, provide DATABASE_URL at both build time and runtime. Keep TLS verification enabled.

Use the same table-owning role at build time and runtime. Flow uses TLS for remote hosts, disables prepared statements, and keeps migration locks within the transaction. Migrations enable row-level security for the Flow tables and revoke access for the default anonymous and authenticated API roles. Use a dedicated database with no conflicting public table names. Give preview builds separate databases. Only run trusted builds with credentials.

## Build and run

On Vercel choose Next.js at the repository root. Use pnpm install --frozen-lockfile and pnpm build. Leave the output directory at its framework default. For a Node server run:

~~~sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
~~~

The build applies pending SQL migrations under a PostgreSQL advisory lock and records versions in flow_migrations before compiling Next.js. No separate migration command, API service or Cloudflare configuration is required. A migration failure stops the build. Back up before upgrades. The first OAuth upgrade disables legacy token accounts and revokes old runner credentials. Reconnect each account in Workers. Existing job and repository IDs are retained.

Migrations set a 60-second statement timeout and a 5-second table-lock timeout inside their transaction. These settings work with transaction pooling and leave normal application and database role settings unchanged. Another build's advisory lock is checked without blocking. Temporary contention is retried for up to two minutes, rolling back each failed attempt first. The log identifies each pending migration and includes the phase and PostgreSQL code on failure. A completed migration is skipped on later builds, including session invalidation migrations. If retries are exhausted, check for another deployment or a long-running database transaction before redeploying.

For development use pnpm dev with PUBLIC_ORIGIN=http://localhost:3000. Only local sample testing needs ALLOW_LOOPBACK=true. Keep it unset on public hosts. Verify /api/health. On first deployment or upgrade from setup-key access, open Flow and use SETUP_KEY to create one administrator. Choose a username (3 to 64 letters, digits, dots, hyphens or underscores) and a separate password of at least 12 characters. Save the password in your password manager. Future logins use only the username and password. Existing job records, connected panels and GitHub accounts are preserved. Previous browser sessions are invalidated.

Sign out from the header to revoke the current session. Browser sessions expire after eight hours. Ten authentication attempts in one minute trigger temporary throttling. Keep SETUP_KEY configured on the server. It cannot log in after setup.

## GitHub OAuth and Actions

1. [Register an OAuth App](https://github.com/settings/applications/new) with the homepage set to PUBLIC_ORIGIN. Set its one callback URL to PUBLIC_ORIGIN/api/github/callback. No GitHub App installation, private key, personal token or webhook is needed.
2. Open Workers and choose Connect GitHub. Sign in and authorize the repo and workflow scopes. Flow also requests offline_access to support expiring OAuth tokens. These grant broad repository access. Use dedicated accounts. Flow stores each authorization encrypted in PostgreSQL. Flow stores and rotates refresh tokens automatically, verifies the GitHub account after rotation, and serializes refreshes across application instances. Reconnect is required if authorization is revoked, its refresh grant expires, or an older saved authorization has already become invalid without a refresh token. To revoke GitHub access, revoke the OAuth App in GitHub settings.
   Flow opens GitHub in a popup and falls back to the current tab when popups are blocked. If you see a GitHub App credential warning, replace both server variables using the same OAuth App. GitHub Apps ignore OAuth App scopes. If the scopes are missing, review the grant in GitHub Settings under Applications, Authorized OAuth Apps, then reconnect the affected account. Only revoke the specific Flow grant if fresh consent is needed. Sync uses the saved token and cannot request additional permissions.

3. Flow searches the public source fork network by owner ID. It reuses a matching fork under any name, otherwise creates one. The source owner uses the canonical Flow repository. Forks and Actions logs are public. The origin, internal account ID and worker files are visible. Credentials stay on the server. Do not use a fork for unrelated projects.
4. Set a worker limit of 1 to 5 per account. Each account has its own maximum of five slots shared between its transfer and browsing runners; there is no additional five-slot limit across all connected accounts. Two due files request at most two transfer runners; their metadata does not create additional demand. Each transfer runner drains multiple jobs and stops when there is no due work. Start worker requests one transfer slot. A single reusable browsing runner stops after one hour without browsing activity; status polling does not extend that hour. Runs retire before GitHub's six-hour deadline, and Flow verifies completion before replacing them. GitHub Actions has no cron or push trigger for the worker; Flow's persistent Node scheduler checks its queues every minute and dispatches only when work is due. A serverless host that suspends the Node process cannot provide that recurring dispatch guarantee without an external scheduler. Disable stops new authorization and invalidates current Flow credentials.

Before publishing worker files or dispatching a run, Flow compares the selected fork's default branch with the complete current default branch of `iamnadith/nileframe-flow` and uses GitHub's repository-level fork sync when the fork is behind or safely mergeable. It verifies the upstream commit is included, then publishes and verifies the exact runner source and managed workflow. A conflict, incomplete comparison, missing workflow inventory, or GitHub permission/rate-limit failure pauses dispatch. The Flow repository itself is reused for its owner; legacy private worker repositories are moved to the canonical source or a verified fork, and Flow does not create a separate `nileframe-flow-worker-*` repository. After enrollment, only `.github/workflows/flow-worker.yml` is retained as an Actions workflow in a managed worker repository. Previous repositories stay capacity-fenced until their runs have been reconciled.

   To disconnect an account, choose Remove on its worker card and confirm. Flow erases its saved token, revokes runner credentials, and hides the account from the worker list. It attempts to disable only the verified Flow workflow and cancel its runs. Transfer records and the GitHub repository remain. If GitHub is unreachable or access was revoked, removal still succeeds and a warning explains that workflow shutdown needs checking. Unconfirmed running slots and dispatches without a run ID remain reserved until positive terminal evidence or a confirmed rejection; the six-hour execution limit is not a queue-expiry guarantee. Protocol migration may show Draining while legacy or unresolved runs are reconciled. Reconnecting the same account restores its original repository association.
   Enabled workers update automatically when their Python source changes before Flow dispatches new work. Probe logs include safe phase and HTTP diagnostics. Worker API requests identify themselves with the NileframeFlow user agent. Older queued runs still need the original valid workflow identity, and transfer credentials respect each account's configured limit of at most five active runs.

5. The generated workflow targets ubuntu-latest. Check [Actions terms](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#actions) before enabling it. GitHub-hosted runners restrict activity unrelated to producing, testing, deploying or publishing the associated software. Routine third-party media transfers fall outside that scope. Use only authorized workloads and infrastructure. Multiple accounts must never be used to bypass limits.

## Nileframe and transfers

Install the companion Dashboard and Media Panel integrations with their own databases and storage. Set the same NILEFRAME_DASHBOARD_URL on Flow and Media Panel. Changing the domain requires reconnecting.

Open Connections. Select Connect Nileframe and sign in at the configured Dashboard. Grant selected panels or all accessible panels, including future eligible memberships. Check the requesting origin before approving. Flow exchanges the one-time code automatically. No client secret needs to be copied. Choose Verify access on each destination and approve the project under its local Media Panel account. Sync panels after membership changes.

1. Open Transfers, then Browse sites. Choose a site and category or search for a title or reference code. Load videos to request a listing from a GitHub worker. Select up to 50 videos across pages and sites, choose a destination and quality, and use Transfer selected. This is a manual selection workflow and includes older pages. The Transfer queue tab tracks the chosen files. Listings are cached for ten minutes, and Refresh updates a page. No transfer is created by merely browsing.
2. Use New transfer for a supported URL or a local file. For browser uploads, storage CORS must permit PUT from the exact Flow origin, allow signed headers and expose ETag for multipart uploads. The file travels directly to storage. Keep the tab open. On interruption, choose the same file, destination, title and code to retry under the original asset ID. A runner still needs to register the upload through Media Panel.
3. Start watchers explicitly. The initial baseline is midnight UTC on the start date. Unknown dates are held for review. Use Browse sites or individual URL transfers for older items. Scheduled GitHub runs can start late. Dispatch manually when immediate polling is needed. Use only sources and hosting resources you are authorized to use.
4. Reference codes are inferred from common release filenames, titles and URLs when not provided. Metadata workers aggregate exact-code R18.dev, LibreDMM, JavTrailers, JAVLibrary and JavDB records, with JavBus as a final fallback. Automatic initial metadata is off by default. Open Metadata, select the media and choose Fetch selected, or open Review and choose Fetch. Compare the source evidence, edit the proposed fields and choose Apply and sync. Manual fetches never apply before that action. You may opt in to Fetch and sync new media automatically; enabling it does not refresh existing records. Applied fields synchronize through the exact bound upload and media ID, including after registration. Source genres synchronize as tags only; Flow does not send category updates to Media Panel, including from older approvals. Original provider taxonomy remains available in project metadata. Actual titles and performer names remain separate from reference codes and provider IDs; unavailable English aliases stay flagged. See [provider coverage](metadata-providers.md). Ambiguous results and manual Flow edits stay in Review. Add or correct a missing code in Metadata > Review, then choose Fetch. Provider failures can be retried. A successful code-only update does not mark actors or other enrichment complete. A panel-side manual edit is preserved as a conflict. Reference-code indexing must be enabled in Media Panel for its dedicated field to be populated.
5. Create custom groups in Media Panel, then open Metadata groups on the destination in Flow Connections. Map source fields such as director, series, label or release year to those existing groups and save. Each panel has its own mappings. Approved media receive the updated assignments on the next sync; group definitions and independent panel edits remain controlled in Media Panel.

## Recovery

Settings → Reset Flow offers two local reset modes. **Clear workspace data** removes transfers/history, watchers, discoveries, browsing cache and metadata/library records while keeping administrator access, connected accounts, destinations and group mappings. **Factory reset** also removes those saved connections and login/configuration records, returning to initial setup. Environment variables and migration history remain; factory reset requires a valid server setup key so the administrator can be created again.

Both modes require the current administrator password and an exact typed phrase. Stop runners and cancel/finish browser uploads first; reset is refused while live claims, dispatches, provisioning or other mutations are pending. Locks and deletion execute in one transaction. Uploaded media/storage objects, GitHub repositories and external grants are not deleted. Back up the Flow database if its tracking history needs to be retained.

Media Panel application consent is separate from a browser sign-in challenge. With the companion persistent-consent update, approved scopes remain authorized until revoked, including after a later sign-in, token refresh or reconnect for the same application/account/installation. Additional scopes require approval. Manage these permissions in Media Panel under Profile → Connections → Connected applications (`/integrations`). Older unbound approvals that cannot be safely associated with the current installation require one explicit confirmation during upgrade; subsequent sign-ins do not repeat it.

Flow rechecks effective access before transfers; it does not cache an approval to bypass revocation. Open approval prompts check automatically while visible and when the browser regains focus. Workspace polling also rechecks approval-blocked jobs and resumes them only after the panel confirms effective access. Polling wakes queued worker demand after deployments or recovered authorization, with a shared 30-second throttle. A connected status in Media Panel is derived from stored effective consent, not an `approved=1` URL parameter. Deploy both applications to apply this behavior.

Runtime database queries have an eight-second application deadline and transactions have a twenty-second deadline. A stalled connection rotates only Flow's connection pool so later requests can recover. The health endpoint checks database readiness; authentication failures show Retry. These limits do not change the separate migration timeout.

Transfers show separate download and confirmed upload progress. Uploaded bytes count only storage acknowledgements, and a replacement upload attempt resets that attempt's counter. Upload completion requires a matching panel receipt; registration and processing remain separate stages until Media Panel reports readiness.

After registration, the file remains Transferred even if processing or metadata follow-up needs attention. Such a record can also appear under Needs attention; it does not return to the pending file-transfer queue. Media ready requires confirmed processing readiness. Dashboard authorization failures link to Connections and are distinct from Media Panel application consent. Reconnecting the affected Dashboard account resumes its authorization-blocked work using the same asset, upload and media IDs.

Back up PostgreSQL and the independent encryption key together with the Dashboard and Media Panel databases and storage. Do not restore a database into a different installation and silently reuse old credentials. If access expires, reconnect, verify local authorization, and retry the same job. Inspect the asset, upload, object and media IDs before taking any manual recovery action. A reference code can identify multiple different files. Never use it alone to repair an association.

Library shows one row per video asset with search, tag, performer, studio, year, destination and status filters. Use Trace for exact asset/upload/media identity and open the cast or tags for the full list. Automatic technical/retail tag labels are excluded; original evidence and manual tags remain preserved.
