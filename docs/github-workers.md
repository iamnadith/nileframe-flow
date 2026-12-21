# GitHub worker audit

Reviewed Drive at b0a0fc7446ce9d9a490d2e8cb93b36f41d47e15c. This review covers the GitHub migration worker lifecycle. It does not cover unrelated Drive storage or playback logic.

| Drive reference | What Flow implements |
| --- | --- |
| src/lib/github-oauth.ts and src/app/api/github/connect, callback | Browser account selection, OAuth code exchange and server-only credentials. Flow stores a single-use session-bound challenge for 10 minutes, uses PKCE and encrypts each token with account-specific associated data. No hook scope is requested because Flow polls GitHub. |
| src/lib/github-worker-setup.ts and src/components/dashboard/github-worker-setup.tsx | Match the canonical source and numeric owner, scan paginated forks, create a missing fork, and reject unrelated or differently enrolled repositories. Subsequent reads use the saved numeric repository ID. An incomplete scan stops without creating a duplicate. |
| src/lib/github-worker-sync.ts and github-worker-workflow.ts | A per-account synchronization lease gates setup. Write only the marker, workflow and Python worker in a non-force Git commit, enable Actions, wait for indexing, and verify all three files at a pinned SHA. A failed sync requires a retry from Workers. |
| src/app/api/agents/route.ts and workers/migration-orchestrator/src/index.ts | Persist the account and repository before marking it ready. A PostgreSQL lease serializes pool checks across Next.js instances. A dispatch reservation is committed before the API call. A concurrent request sees the lease or the reservation. |
| src/lib/migration-worker-runs.ts and the orchestrator's reconciliation loop | Compare Actions titles with dispatch IDs, retain remote run IDs and look up individual missing runs. Queued and waiting runs hold slots. A missing ID after an uncertain response holds capacity for ten minutes. A known unfinished run retains its slot until completion can be confirmed. |
| .github/workflows/migration-worker.yml and workers/migration-worker | Flow uses GitHub OIDC and a short-lived Flow credential instead of a shared secret in workflow inputs. The exchange validates the issuer, audience, repository ID, owner, visibility, branch, commit, workflow, runner and event. Transfer credentials require a matching dispatch and a current first-attempt run. |
| src/lib/migration-queue-database.ts | Jobs use atomic PostgreSQL claims, renewable leases, generation checks and exact media identities. Worker loss cannot authorize a stale completion. |

## Operational behavior

- One account per GitHub user ID. Set each limit from one through five. Flow additionally caps this entire pool at five concurrent transfer dispatches. The cap applies to Flow-issued work. Externally triggered workflows cannot be prevented from appearing in GitHub.
- Job submission, watcher control and upload completion request a pool check after the HTTP response. Scheduled probes on each enabled repository check every 15 minutes. A probe receives no transfer token. Active workers drain due work and stop when idle or when the time budget expires. Workers do not wait indefinitely for future jobs.
- While Workers is open it refreshes Actions every 30 seconds. Missing runs are checked by ID. If GitHub cannot establish capacity, automatic dispatch pauses until a later successful check. Enabled workers are synchronized automatically when their generated Python source hash changes. Sync can also be requested manually. Public forks expose the worker code, account identifier and Flow URL. Sensitive transfer output is redirected away from Actions logs.
- Each GitHub-hosted job uses ubuntu-latest. Review [GitHub's Actions terms](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#actions). Hosted runners restrict tasks unrelated to producing, testing, deploying or publishing the repository software. Do not use account pooling to circumvent usage limits.
- A fork made by another installation, a private repository with a colliding name, or an inconsistent owner requires review. Flow leaves those files untouched. The upstream repository itself cannot be the worker target.

## Verification boundary

The local suite uses disposable PostgreSQL databases and GitHub response fixtures. It exercises simultaneous dispatch requests, the global cap, per-account caps, rename detection, provisioning, cached and missing runs, and signed local OIDC fixtures. Local media tests use a generated MP4, sample storage, Dashboard consent, Media Panel registration and the processor. These tests cannot verify live provider permissions, GitHub indexing delays, public deployment connectivity, or a specific Supabase account. Verify those separately before production use.

Worker probes send a stable NileframeFlow service user agent. Probe errors include the failed phase and a safe HTTP status without credentials or request URLs. Listing and metadata requests use the same bounded worker pool as transfers. A late first run is matched against its original dispatch record and signed workflow identity, so queue delay alone does not invalidate it.

Finite runs now retain sanitized stderr diagnostics and write transfer outcome counts to the Actions summary. Approval blocks are distinct from failed downloads. A real permanent transfer failure fails the Actions job. Raw downloader stdout stays suppressed. Failed metadata lookups and missing English fields retry with backoff, up to five attempts, including when only the scheduled probe is active. An explicit fresh lookup resets that budget.

Upload consent is checked on the selected Media Panel. Dashboard membership alone does not grant local upload consent. `panel_approval_required` blocks a transfer before downloading bytes. Transfers and Connections expose the approval link. Only a successful panel session for the same installation resumes affected jobs, preserving their asset ID, upload ID, stage and metadata.
