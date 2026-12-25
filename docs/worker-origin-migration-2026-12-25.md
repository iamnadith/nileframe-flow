# Worker origin changes

Worker synchronization must consider the exact rendered PUBLIC_ORIGIN as well as the Python/workflow protocol. A domain change otherwise leaves the desired worker version unchanged even though FLOW_URL must change. The new environment-specific desired version includes both. The existing protocol/source version remains available for compatibility checks.

An origin change may reuse an already bound worker repository only when its numeric ID, owner, account, branch and current verified immutable source pin match the database. The current enrollment marker must match the marker at that verified pin. Cross-origin migration requires canonical HTTPS origins; another installation's marker, missing provenance, a removed account, a changed owner/repository/branch or a tampered marker fails closed. This is not a relaxed rule for adopting arbitrary forks.

Publication rechecks enrollment at the exact branch HEAD, including after a failed compare-and-swap retry. Writes require the current unexpired synchronization lease and account/repository/branch binding. Worker code, workflow and marker are published in one Git tree and verified at the new immutable pin before the new admission record is saved. Existing runner reservations, configured budgets and six-hour old-pin grace remain intact. The prior instance must be stopped before moving a shared database to a different origin; this mechanism does not elect a leader among concurrently configured origins.

The domain configuration does not retarget Dashboard refresh tokens to a different issuer. GitHub/Dashboard OAuth callback allowlists may also require owner-side configuration when moving domains. No production domain was changed during these local audits.

Local validation and deployment receipts are recorded below once the final source is frozen. A successful local origin migration fixture is not evidence that a production domain has been changed.

## Local release validation

The final frozen source passed55 scoped PostgreSQL tests in the origin and worker-pool suites, full TypeScript, scoped ESLint and diff check. The subsequent root production Turbopack build passed with35 migrations. The complete repository TypeScript test run passed352 tests, zero failures (.runtime/pg-audit-7b20b4fb-3d53-4ba6-9ebf-e733627b54c8). These overlap and are not summed as independent coverage.

The origin fixtures cover atomic marker/workflow/Python publication and exact-byte verification, environment-specific version/pin persistence, six-hour previous-pin grace, unchanged slot budget, foreign/missing/tampered provenance, account removal, synchronization expiry, repository/owner/branch substitution, unsafe origins, same-origin compatibility and marker changes at a Git compare-and-swap retry. The production domain was not changed for testing. Deployment and same-origin account synchronization require separate observation.
