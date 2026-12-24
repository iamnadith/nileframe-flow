# Reference-code precedence correction

The current queue showed title codes such as IPTD-318, FSET-335, PSD-309 and KIBD-016 assigned unrelated DM identifiers. The browser/watcher worker inferred from URL before title; browse transfer creation then accepted that inferred value as authoritative.

Inference now ranks non-URL title/filename evidence first, limits URL inference to the decoded pathname (not host/query), excludes common episode/technical labels and returns no match for multiple distinct codes in one title. A user's explicitly entered manual code remains authoritative. TypeScript and Python use the same rules. Server-side browsing recomputes cached display/selection codes, and watcher ingestion recomputes worker-reported codes rather than trusting an older runner's URL-first result.

Validation: three TypeScript inference tests, 115 offline Python worker tests and 30 PostgreSQL API tests passed during this change. Generated worker source updated. This prevents new bad assignments; it does not silently rewrite existing jobs or approved Panel metadata. Existing affected jobs require an exact-asset repair using the reference-code edit/version fence, retaining transfer/upload/media identity and invalidating obsolete metadata claims. That live repair remains open.

## Live repair inventory

Read-only inspection found nine mismatches. All were unregistered (`media_id` null), version zero, lookup failed and without editorial patches. Exact IDs and snapshots are retained in ignored runtime repair-plan artifacts. The normal reference-code API must be used with a fresh version check before each repair; this snapshot is not authorization to merge records or overwrite later edits.

| Asset prefix | Current code | Title code |
| --- | --- | --- |
| 4ecba24c | DM-70 | KIBD-016 |
| befe8ad4 | DM-13 | MNT-010 |
| bd4b25da | DM-13 | URAD-056 |
| 7efe779d | DM-80 | IPTD-318 |
| b221a199 | DM-13 | PSD-309 |
| 881f1b46 | DM-70 | WNZ-305 |
| 70c6f342 | DM-67 | PBD-036 |
| 28a2f459 | DM-13 | FSET-335 |
| 62f74e1d | DM-79 | IPTD-306 |

The computer-use browser session could not initialize (`failed to write kernel assets`), so no authenticated production correction has been performed. Other testing continues. Health release `pg-client-pool-title-reference` distinguishes a deployment containing both the pg adapter and title-first inference changes from the previous shared marker.
