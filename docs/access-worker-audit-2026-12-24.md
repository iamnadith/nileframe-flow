# Access and GitHub worker recovery audit — 2026-12-24

## Changes

- Keep the auto-enrolled Dashboard client ID on URL-only settings saves; a changed client does not inherit the old secret.
- Recheck open approval challenges automatically and use the newest approval URL. Recover approval-blocked jobs only after current authenticated Media Panel authorization succeeds, preserving exact job/asset/upload/media identity and metadata.
- Save GitHub OAuth refresh grants encrypted alongside access tokens. Serialize refreshes across instances, fence reconnect/removal generations, and stage rotated grants before identity verification so a transient verification outage does not discard the replacement refresh token. Legacy grants remain readable. Definitively invalid legacy grants still require interactive authorization; discarded refresh tokens cannot be reconstructed.
- Recover enabled accounts stuck in needs_sync or expired provisioning. Isolate account failures, preserve ambiguous dispatch reservations, and enforce each account's configured maximum of five runners instead of a second global five-run cap.
- Wake demand-based dispatch after connection and during workspace polling, with a database-backed throttle. Removal still erases authorization immediately and restricts captured-token shutdown to the enrolled repository and known workflow operations.
- Hold old automatic title-derived metadata synchronization while its queued v7 lookup is outstanding. Manual edits are preserved.

OAuth behavior follows [GitHub's current OAuth App authorization documentation](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps): offline_access requests a refresh-capable grant; no GitHub App installation or webhook is required.

## Local validation

All passed: 14 PostgreSQL OAuth rotation/concurrency tests, 28 worker-pool tests, 6 panel-access recovery/settings/wakeup tests, 26 API tests, 5 reset tests, 31 metadata synchronization tests (110 total), production build/migrations, scoped ESLint and diff checks. Browser approval checks cover automatic resume, updated approval links, deduplicated verification, cancellation and unmount safety. Disposable databases and build output are on E:; no production writes were made by the audit scripts.

## Live baseline before publication

The affected destination is nileframe.nadith.pro. Its Flow consent is approved and not revoked. Xhub is a separate installation and has no matching transferred assets in this audit.

The actual three transfers are JUR-944, NACT-231 and ROE-503. All three Media Panel records are ready, with older format-3 metadata, one performer and blank descriptions. Their corresponding Flow records have queued format-7 lookups but still contain format-5 metadata. They have not yet received the new cast/description data. The enabled GitHub account is needs_sync with an older saved 401 error and no recorded runs; the reported reconnect has not produced a newer saved callback in the audited database.

A fresh public-source ROE-503 lookup produces format 7, Minami Nakajima and Hanjo Saji, a 162-character title and separate 561-character English description, 15 tags, and no pending English fields. Series remains unavailable. This is local provider verification, not proof of production synchronization. JUR-944 and NACT-231 source checks are documented in the preceding metadata audit.

## Release verification boundary

After publication verify health release `metadata-v7-access-recovery`, migrations 0017/0018, account provisioning/Actions runs, and exact-identity metadata receipts for all three records. If the older token is invalid and has no refresh grant, one successful authorization after deployment is required. Code publication alone does not prove a live callback, worker dispatch or completed metadata synchronization.
