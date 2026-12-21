# Nileframe Flow

A self-hostable control panel for UAV video downloads, watcher rules, reference-code metadata, GitHub Actions worker accounts, and uploads to connected Nileframe Media Panels.

Deploy this repository as one Next.js application. Set the seven server variables in the [installation guide](docs/install.md), then run `pnpm install --frozen-lockfile`, `pnpm build` and `pnpm start`. The build migrates PostgreSQL automatically. Supabase transaction mode is supported with prepared statements disabled.

Connect each GitHub account via OAuth. Flow finds renamed forks, manages worker files, and reconciles Actions runs against durable dispatch records. See the [worker audit](docs/github-workers.md) for limits, hosting terms and live checks.

Nileframe Dashboard authorizes access. Media Panel registers and processes uploads. Flow tracks each asset, metadata revision and synchronization receipt independently of the reference code.

Reference codes automatically queue metadata lookups with English preference on GitHub runners. Verified exact-code fields synchronize to the same registered media, including after upload. Manual edits are preserved. Titles and codes stay separate; proper names use verified aliases or their actual original spelling. The linked Library connects actors, studios, series, directors and tags to releases and individual assets. Categories, runtime and per-field provenance are retained. Missing verified fields and English aliases are marked explicitly. See [provider research and live checks](docs/metadata-providers.md).

Media Panel requires its own upload consent once per connection. Flow checks this before manual transfers, preserves selections during approval, and resumes blocked transfers with their existing identities after access is confirmed.

[Architecture](docs/architecture.md) | [Trace model](docs/trace-model.md) | [Local integration tests](docs/audit.md)
