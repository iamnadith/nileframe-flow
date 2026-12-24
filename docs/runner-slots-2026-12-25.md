# Account runner slots

The generated workflow now uses five stable concurrency groups, one per slot, instead of a new group per dispatch. Scheduled probes share slot 1; browsing consumes a slot in the same account budget. Invalid dispatch slots fail the job condition before runner allocation. Each account can configure one to five workers, and aggregate demand can use multiple accounts independently.

Migration 0029 adds durable repository/run/slot ownership. Unknown dispatch outcomes do not expire after six hours: execution lifetime does not establish that a queued GitHub run has ended. Reconciliation includes scheduled runs, every nonterminal status and completed runs needed to resolve short or uncertain dispatches. Partial API reads and identity failures retain capacity. Known former numeric repository IDs are checked and their verified enrolled workflows disabled before activating another repository. Numeric identity permits repository renames without trusting a stale name.

Existing credentials may drain while new exchanges and starts are fenced during protocol migration. The account API exposes `capacityState` and `canDispatch`; desktop/mobile controls show draining and disable Start. The aggregate display counts configured account limits rather than presenting a global five-slot limit.

Account removal revokes local credentials and attempts verified workflow shutdown/cancellation, without deleting repositories or transfer history. An incomplete shutdown remains a warning and a durable reservation. A cleanup allowlist bug involving encoded timestamps was found by the broader API tests and corrected. Test fixtures now supply signed commit/event/slot identities and preserve unresolved retirement evidence after repository ownership changes.

Boundaries: slot concurrency constrains the enrolled workflow in its repository. Previously undiscovered copies, user-edited workflows and unrelated Actions are outside this managed cap. GitHub listings are not an atomic proof that an invisible legacy run is absent; migration uses conservative durable reservations and repeated inventory, with no age-only release. GitHub can replace a pending run in one concurrency group; the queue and dispatch receipt survive for reconciliation. Lowering a configured limit does not forcibly terminate existing transfers.

Validation: 106 cases passed in the combined isolated PostgreSQL/runner test invocation (pool, workflow trust, token refresh, slot migration, actual generated workflow expressions and jobs API). Scoped ESLint completed with no errors and one existing unused import warning. The compiled browser audit passed all eight populated/empty pages at desktop/mobile sizes and dark desktop, including draining Start disabled, a separately ready account enabled, and aggregate configured capacity. Its final status is 2026-12-24T21:06:43Z, exit zero. Production build evidence is recorded separately after the final source check.

This is local validation, not a claim that production workflows have already migrated or that every external metadata source is available.

Final combined production build passed at 2026-12-24T21:08:01Z, including migration 0029, TypeScript and static generation, after the encoded-timestamp cleanup fix.
