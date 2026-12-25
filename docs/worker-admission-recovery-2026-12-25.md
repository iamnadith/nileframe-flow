# Recovery from an unresolved historical dispatch

The production account was held at protocol 0 by a historical uncertain dispatch without a GitHub run ID. The legacy browsing run had ended, but the old activation gate required every legacy reservation to disappear. That could park the account indefinitely even when its configured five-worker limit had spare capacity. No reconnect was required and the historical dispatch was not erased.

Migration 0030 records a separate runner admission budget and immutable authored SHA/budget on new dispatches. Historical generated Flow dispatches remain quarantined single-job reservations. The scheduler chooses the largest budget B such that B plus quarantined owners does not exceed the configured account limit (at most five). A single unresolved owner on a five-worker account therefore permits a verified four-slot workflow. Five unresolved owners still admit zero. Larger-budget historical owners, previous repository ownership and unverified external runners remain conservative; no reservation expires solely because time passed.

The actual generated YAML enforces this budget in input choices and the job condition before runner allocation. Scheduled probes share slot 1. Zero-budget YAML has no schedule and a false job condition. Publication disables the workflow, verifies its pinned content, and persists SHA/budget before activation. Pool lease and account comparisons fence activation and dispatch. A changed activation is disabled again. Credential issuance rechecks current protocol/budget/provenance after asynchronous GitHub verification; signed but now-incompatible workflows cannot borrow an earlier admission decision.

The account API and responsive worker rows expose the retained reservation and the admitted managed slots. Existing metadata/file identities, OAuth credentials, repositories and manual Panel edits are preserved. This applies to Flow-managed single-job workflows; out-of-band historical reruns or unrelated/user-edited workflows are not a defensible provider-wide concurrency guarantee.

Validation:

- 53 PostgreSQL pool/generated-workflow tests pass, including the actual migrated paused-account path to budget 4, unchanged historical ownership, publication order, zero budget, larger old owners, cross-account demand, probe sharing and unverified-source fencing.
- 64 workflow trust/token/API tests pass, including protocol and budget changes during asynchronous credential verification.
- Scoped ESLint passes (the unchanged UI unused-import warning remains), TypeScript passes, and the full production build with migration 0030 passed at 2026-12-25T02:37:57Z.

Publication and live recovery must be verified separately. The private metadata repair previews are not applied by this change.


Live closeout: commit 2c32478 deployed successfully (deployment 8834966065). Read-only database checks confirm protocol1, runner_slots4, configured limit5 and last_error null, with the original uncertain reservation retained. GitHub reports the workflow active, and its actual default-branch job condition admits only slots1..4 with the stable slot concurrency group. The account therefore recovered without reconnecting or deleting the historical dispatch.

The responsive console audit passed all eight populated/empty views, desktop/mobile sizing and dark desktop, including the neutral retained-reservation note. A follow-up changes the Workers page background check from inspection-only to the existing demand-bounded automatic pool endpoint, so explicitly queued metadata can resume after capacity recovery without waiting for another page or scheduled probe. No due work still means no dispatch; this uses the already-tested pool demand logic. Its production build passed at 2026-12-25T02:47:36Z. Seven metadata lookups were still queued at the last live snapshot; completed transfers remained eleven. Actual fresh lookup receipts remain to be observed.
