# Reference-code precedence correction

The current queue showed title codes such as IPTD-318, FSET-335, PSD-309 and KIBD-016 assigned unrelated DM identifiers. The browser/watcher worker inferred from URL before title; browse transfer creation then accepted that inferred value as authoritative.

Inference now ranks non-URL title/filename evidence first, limits URL inference to the decoded pathname (not host/query), excludes common episode/technical labels and returns no match for multiple distinct codes in one title. A user's explicitly entered manual code remains authoritative. TypeScript and Python use the same rules. Server-side browsing recomputes cached display/selection codes, and watcher ingestion recomputes worker-reported codes rather than trusting an older runner's URL-first result.

Validation: three TypeScript inference tests, 115 offline Python worker tests and 30 PostgreSQL API tests passed during this change. Generated worker source updated. This prevents new bad assignments; it does not silently rewrite existing jobs or approved Panel metadata. Existing affected jobs require an exact-asset repair using the reference-code edit/version fence, retaining transfer/upload/media identity and invalidating obsolete metadata claims. That live repair remains open.
