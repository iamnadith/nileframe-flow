# Nileframe Flow

A self-hostable control panel for UAV video downloads, watcher rules, reference-code metadata, GitHub Actions worker accounts, and uploads to connected Nileframe Media Panels.

Deploy this repository as one Next.js application. Set the seven server variables in the [installation guide](docs/install.md), then run `pnpm install --frozen-lockfile`, `pnpm build` and `pnpm start`. The build migrates PostgreSQL automatically. Supabase transaction mode is supported with prepared statements disabled.

Connect each GitHub account via OAuth. Flow finds renamed forks, manages worker files, and reconciles Actions runs against durable dispatch records. See the [worker audit](docs/github-workers.md) for limits, hosting terms and live checks.

Nileframe Dashboard authorizes access. Media Panel registers and processes uploads. Flow tracks each asset, metadata revision and synchronization receipt independently of the reference code.

[Architecture](docs/architecture.md) | [Trace model](docs/trace-model.md) | [Local integration tests](docs/audit.md)
