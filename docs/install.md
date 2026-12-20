# Install Nileframe Flow

Flow is a single-operator workspace. Anyone holding the installation key can administer all connected accounts. Keep it private. Use separate deployments and databases for separate operators.

## Services

1. Install the companion Dashboard and Media Panel integration code before connecting Flow. They require their own PostgreSQL databases. Keep Media Panel's normal storage, connector enrollment and processing workers configured. Flow does not replace the processor.
2. Set NILEFRAME_DASHBOARD_URL to the same HTTPS Dashboard origin on Flow and Media Panel. Do not include a path. The legacy NILEFRAME_ACCESS_ORIGIN variable is a fallback for existing Media Panels. A changed Dashboard is a new trust boundary. Reauthorize accounts and check installation IDs before resuming jobs.
3. Use Node.js 22.9 or newer and pnpm 10.20.0. Run the following from the Flow root.

~~~sh
pnpm install --frozen-lockfile
node tools/generate-worker.mjs
pnpm check
pnpm build
~~~

## Local development

Copy apps/api/.dev.vars.example to apps/api/.dev.vars. Replace every placeholder. Generate two independent random values by running this command twice. Use one for SETUP_KEY and one for ENCRYPTION_KEY. Keep the latter as 64 hexadecimal characters. Save it separately from the database backup.

~~~sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
~~~

Create an empty PostgreSQL database dedicated to Flow and set DATABASE_URL in apps/api/.dev.vars. Loopback development uses plain TCP. Hosted databases require a valid TLS certificate. The migration command uses DATABASE_URL from the shell first and falls back to apps/api/.dev.vars. Confirm the target before running it.

For the Next development server, set PUBLIC_ORIGIN=http://localhost:3000 in .dev.vars, then run the database command and start the two dev processes in separate terminals.

~~~sh
pnpm db:migrate
pnpm dev:api
pnpm dev
~~~

Open http://localhost:3000. The Next development server forwards /api to the local Worker on port 8795. A hosted runner cannot reach localhost. Keep local test credentials out of production.

To run API tests, set TEST_DATABASE_URL in your shell to a separate disposable PostgreSQL database and run `pnpm test`. Tests create and drop a unique schema. See [the audit guide](audit.md) for the full local sample setup.

## Cloudflare Pages

1. Create a dedicated PostgreSQL database for Flow. Use a direct connection URL such as `postgresql://flow:URL_ENCODED_PASSWORD@db.example.com:5432/nileframe_flow`. The hostname must be reachable from the deployed Worker over TCP and support TLS. Set DATABASE_URL in your deployment shell through your secret manager. Run the migration from the repository root before first use and after pulling new migrations. This creates tables in the selected database and skips migrations already recorded. It does not import existing SQLite records.

~~~sh
pnpm db:migrate
~~~

2. In Cloudflare Pages create a project using the private Flow repository. Use the repository root, build command **pnpm build**, output **apps/web/out**, and compatibility date 2026-08-06 or later. The static export includes an advanced-mode _worker.js that handles /api and passes other paths to ASSETS.
3. Enable the `nodejs_compat` compatibility flag. Add `DATABASE_URL` as an encrypted runtime secret pointing at the same PostgreSQL database. Flow connects directly, with at most one database connection per request. Check your connection limit before increasing worker concurrency. Never put this URL in a NEXT_PUBLIC variable or GitHub runner settings. Configure runtime variables PUBLIC_ORIGIN (the final HTTPS Flow origin without a trailing slash) and NILEFRAME_DASHBOARD_URL. Add SETUP_KEY and ENCRYPTION_KEY as encrypted runtime secrets. Leave ALLOW_LOOPBACK unset. Use independent preview bindings and credentials. Never deploy apps/api/wrangler.jsonc as the production configuration.
4. Redeploy after binding changes. Verify /api/health, unlock Flow, and open Connections. Select Connect Nileframe and sign in at the configured Dashboard. Grant selected panels or all accessible panels, including future eligible memberships. Check the requesting origin before approving. Flow exchanges the one-time code automatically. No client secret needs to be copied. Choose Verify access on each destination and approve the project under its local Media Panel account. Sync panels after membership changes.
5. Connect a GitHub account in Workers. The account needs permission to create a dedicated private repository and manage its contents, Actions settings and workflow files. Provision the worker, inspect the generated workflow, then dispatch it. Repeat for other accounts. The runtime uses GitHub OIDC. Keep account tokens out of repository files and Actions inputs. Disable the Flow account and disable the generated workflow in GitHub to stop scheduled runs entirely.
6. Use New transfer for a supported URL or a local file. For browser uploads, storage CORS must permit PUT from the exact Flow origin, allow signed headers and expose ETag for multipart uploads. The file travels directly to storage. Keep the tab open. On interruption, choose the same file, destination, title and code to retry under the original asset ID. A runner still needs to register the upload through Media Panel.
7. Start watchers explicitly. The initial baseline is midnight UTC on the start date. Unknown dates are held for review. Use individual URL transfers for older items. Scheduled GitHub runs can start late. Dispatch manually when immediate polling is needed. Use only sources and hosting resources you are authorized to use.
8. Under Metadata review the returned code, provider and fields before approval. A runner applies approved changes through the bound upload. A panel-side manual edit is preserved as a conflict. Reference-code indexing must be enabled in Media Panel for its dedicated field to be populated.

## Recovery

Back up PostgreSQL and the independent encryption key together with the Dashboard and Media Panel databases and storage. Do not restore a database into a different installation and silently reuse old credentials. If access expires, reconnect, verify local authorization, and retry the same job. Inspect the asset, upload, object and media IDs before taking any manual recovery action. A reference code can identify multiple different files. Never use it alone to repair an association.
