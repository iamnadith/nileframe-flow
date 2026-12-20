# Nileframe Flow

A self-hostable control panel for UAV video downloads, watcher rules, reference-code metadata, GitHub Actions worker accounts, and uploads to connected Nileframe Media Panels.

The Next.js interface and control API target Cloudflare Pages. Flow uses its own PostgreSQL database through `DATABASE_URL`. Run `pnpm db:migrate` before starting the API. Finite runner jobs perform the heavy transfers. Media Panel owns registration and processing; Flow retains exact per-media identity, metadata provenance, synchronization history, and recovery state.

Nileframe Dashboard is the connection hub for web, desktop, and mobile projects through registered OAuth applications and versioned scoped APIs.

**Development preview.** Read the [installation and deployment guide](docs/install.md), [architecture](docs/architecture.md) and [trace model](docs/trace-model.md). Requires the companion integration changes in Nileframe Dashboard and Media Panel. Deployment and live runner validation are pending.

Flow owns source lookup, editorial approval and synchronization. Media Panel registers and processes the source. An identical release code never authorizes writing to a different upload. The integration uses the installation, project, job, asset, upload and media identifiers to preserve that distinction.

See the [connectivity guide](docs/connectivity.md) for account enrollment, consent, upload grants, registration and metadata synchronization.

Run the [local integration audit](docs/audit.md) to exercise Dashboard consent, media registration, processor readiness and metadata conflict handling with generated test files.
