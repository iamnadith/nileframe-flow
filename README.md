# Nileframe Flow

A self-hostable control panel for UAV video downloads, watcher rules, reference-code metadata, GitHub Actions worker accounts, and uploads to connected Nileframe Media Panels.

Deploy this repository as one Next.js application. Set the applicable server variables in the [installation guide](docs/install.md), then run `pnpm install --frozen-lockfile`, `pnpm build` and `pnpm start`. The build migrates PostgreSQL automatically. Supabase transaction mode is supported with prepared statements disabled.

Choose [worker locations](docs/worker-locations.md) under **Workers**. Run on the Flow server with Dockerfile.server, or enable **External workers** and select GitHub Actions, Local hosted, or both. GitHub OAuth settings are optional for server-only and Local hosted deployments.

For GitHub Actions, connect each GitHub account via OAuth. Flow finds renamed forks, manages worker files, and reconciles Actions runs against durable dispatch records. See the [worker audit](docs/github-workers.md) for limits, hosting terms and live checks.

[Dashboard sign-in and panel access](docs/dashboard-access.md) explains how to connect a panel, grant Flow access and revoke it. Nileframe Dashboard authorizes access. Media Panel registers and processes uploads. Flow tracks each asset, metadata revision and synchronization receipt independently of the reference code.

Flow requests metadata once for new media by default. Use **Fetch selected** to refresh existing records. Temporary failures can retry up to three total attempts within a request. A successful lookup with missing fields does not trigger another fetch. Disabling the first lookup leaves automatic sync enabled for verified manual fetches and saved edits. Verified exact-code fields synchronize to the same registered media, including after upload. Manual edits are preserved. Titles and codes stay separate; complete available cast credits keep individual identities, original spellings and verified English names. Source genres sync as tags, preserving Media Panel categories. Source captions/descriptions, runtime, directors and provenance remain available when supplied. Missing fields and English names are marked explicitly. See [provider research and live checks](docs/metadata-providers.md).

The compact console includes searchable worklists, desktop/mobile layouts, light/dark themes and Ctrl/Cmd+K navigation. Users create custom groups in Media Panel and map source fields to those groups in **Metadata map**. Flow links to the panel settings for group management. Group synchronization and casts above 24 names require the companion Media Panel integration update. See the [interface overview](docs/ui-redesign.md).

Media Panel requires its own upload consent once per connection. Flow checks this before manual transfers, preserves selections during approval, and resumes blocked transfers with their existing identities after access is confirmed.

[Architecture](docs/architecture.md) | [Trace model](docs/trace-model.md) | [Local integration tests](docs/audit.md)
