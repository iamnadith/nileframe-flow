# Flow sign-in and panel access

Flow owns its users' passwords, email verification, Google sign-in, authenticator enrollment and passkeys. Dashboard synchronizes the verified Media Panel identity and eligible panel access. Global Dashboard administrator status does not grant access to someone else's Flow installation or panels.

## Connect an installation

1. Configure Dashboard, Media Panel and Flow with their own databases and stable secrets. Set the same `NILEFRAME_DASHBOARD_URL` in Media Panel and Flow. Set Flow's `PUBLIC_ORIGIN` to its public HTTPS origin. Preserve the Flow encryption key and database across upgrades.
2. In Media Panel, set its canonical Panel URL, connect and verify the Dashboard installation, and synchronize users. Dashboard must match an unambiguous verified panel identity. Users can review their linked memberships in My Panels.
3. Initialize Flow with its installation key. Complete the installation's Connections setup and application registration through Dashboard. Only the exact registered application and `/api/connect/callback` are used for this panel connection; that callback is distinct from Google's callback.
4. The default Flow application policy accepts verified administrators and super administrators of connected eligible panels. Existing application or panel blocks still deny access. A global Dashboard administrator role cannot substitute for panel membership. Restricted installations may apply their configured role policy; a rule cannot create or elevate a panel account.
5. Configure Flow email delivery with `AUTH_RESEND_KEY` and `AUTH_EMAIL_FROM`. Configure its optional Google client with `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET`; register the exact Flow callback `/api/auth/callback/google` on that client. Dashboard and Media Panel keep their own provider configurations and passkeys.
6. Flow sign-in presents email, Google and passkey only. Existing connected account records can sign in; automatic provisioning for eligible first-time panel users is still unfinished. The removed panel-link menu is not a prerequisite users should be instructed to find. Account synchronization must be completed server-side before this limitation can be considered resolved.

## Sign-in and recovery

After linking the panel identity, use Flow's email and password form. An account without a Flow password verifies its synchronized email before creating one. Every password login requires another email verification code, even when the authenticator is disabled. An enabled authenticator or recovery code is required as well. Flow's Google and passkey sign-ins use Flow-owned credentials and still complete Flow email verification and live panel authorization. Normal sign-in reuses the established connection without repeating Dashboard consent.

Open /profile for Account, Security, Connections and Preferences. Panel users can edit their Flow name and manage password, authenticator, recovery codes and passkeys. Local installation sessions also have a profile, with username/password changes requiring the current password. Flow email delivery must be configured; the sign-in page no longer exposes a Dashboard-provider fallback. Dashboard and Panel methods remain separate.

Connections shows selected or all authorized panels. Panel sign-in methods are display-only information shared by that panel, not Flow's available providers. A successful manual Sync panels refreshes account access once. Routine workspace refreshes do not restart sign-in checks. Temporary access-check failures keep the existing workspace and drafts mounted with interaction paused until Retry succeeds; confirmed denials still remove access.

Forward the original host, protocol and Origin headers through the proxy. Browsers must reach the public origins of all three services. Use the exact registered callbacks; an internal hostname or different path can invalidate the request.

## How access changes

- Each Flow request checks the current Dashboard grant, account and eligible panel memberships. Concurrent checks for the same grant share one in-flight request. An applicable application or panel block overrides role eligibility. Removing a block does not create missing panel membership.
- Flow rechecks grants when a worker claims a transfer, watcher scan or metadata lookup. A disconnected destination stops requesting workers for member work. The local administrator can still run source-only metadata lookups offline. A temporary access check failure defers work without charging a transfer or lookup attempt. Use **Sync panels** after restoring a missing membership.
- A usable panel needs an enabled, synced installation, an unambiguous verified membership, a local admin or superadmin role, the configured Flow role policy, no matching block, and inclusion in the user's authorization. A Flow rule cannot create a panel account or elevate a role. A panel administrator can block an application on that panel for everyone.
- Local panel approval belongs to the Dashboard origin, installation, client and local account. New permissions require approval. The Dashboard installation link is shared by the whole panel and survives individual sign-out, disconnection and revocation. Verified panel members can see the system connection. Administrators can manage panel applications and connector settings.
- The local Flow administrator and the verified owner of this Flow OAuth application can manage workers and worker desktops. Application ownership is derived from the current client-bound Dashboard grant and still requires eligible connected panel access. Global Dashboard administrator status does not confer Flow ownership. Other members receive panel-scoped worker activity and connection-checked retry controls. Application ownership does not unlock workspace reset, installation settings or media outside the user's panel scope.
- **Sign out** ends a Flow browser session. Normal Flow sign-in reuses the established panel connection without requesting Dashboard consent. Re-linking a panel account replaces its prior Dashboard grant for this installation; browsers using that earlier grant must sign in again. **Disconnect** also removes that Flow account's local credentials, disables its destinations and requests revocation in Dashboard. If Dashboard is unreachable, verify revocation in Dashboard account settings. **Revoke access** in Media Panel removes the personal approval on that panel. **Block on this panel** suspends access there for every account using that application.

## Lifetimes and recovery

Server applications with offline panel permissions use a persistent grant and rotating refresh credentials. Authorized connections do not have a calendar cutoff. Access tokens still expire after 15 minutes, Flow browser sessions after 30 days, and unused Media Panel approval requests after 30 minutes. Account suspension, security changes, revoked grants, lost permissions or changed credentials can still require sign-in or approval.

During upgrade, valid offline server connections with an unused, unexpired refresh credential are migrated. Expired and revoked credentials stay invalid. Deploy compatible Dashboard and Media Panel versions before enabling member sign-in in Flow. Flow's existing build migration runs `0061_dashboard_sessions.sql`. Dashboard and Media Panel upgrade their integration tables using their existing initialization paths.

If Dashboard is unavailable, the local administrator can still sign in. Member operations require live access. If the first panel check fails, choose **Retry verification**. While approval is pending, a temporary outage hides the link until the next successful check. An explicit denial ends the pending check. Restore the relevant permission before trying again. An interrupted rotation can require reconnecting because retrying a used refresh credential would revoke the grant. A status outage leaves local consent intact. Verify access again after recovery.

## Metadata

Open **Metadata map**, select a destination, and use **Add mapping** when no mapping exists. For a multi-site map, use shared fields for all selected sites and site-specific fields for the sites that supply them. Site overrides apply only to the matching source. Assign a default for each site to use that mapping when choosing a panel for transfers and watchers. Manage library groups in the linked Media Panel settings with an authorized account, then sync the panel in Flow.

## Flow-owned Google sign-in

When Flow email verification is configured, its sign-in options load from local runtime and application settings without contacting Dashboard. Google and passkey buttons use Flow-owned authentication. The sign-in page has no separate panel-link action. Existing installation/account connections retain their validation; automatic first-time account provisioning remains unfinished. Successful sign-in and every protected request still require live eligible panel access. Installations without Flow email configuration retain the existing panel sign-in recovery flow.

Configure `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET` with the Google OAuth client owned by this Flow installation. Register the exact redirect URI `https://YOUR-FLOW-HOST/api/auth/callback/google` (using the configured `PUBLIC_ORIGIN`). Flow also needs `AUTH_RESEND_KEY` and `AUTH_EMAIL_FROM` for the final email verification step. The normal Google button uses Flow's client and callback, independently of Dashboard's Google client.

Google sign-in only authenticates an existing synced Flow email account with a currently connected, eligible panel grant. It does not create panel access or grant infrastructure rights. Flow requires its own email code before binding the Google subject or issuing a browser session; an enabled authenticator or recovery code is required as well. Subsequent requests continue checking current panel authorization. A different Google subject cannot silently replace an existing binding, even with the same email.

Local integration tests exercise signed Google ID tokens and mocked Google token/JWKS services. Actual Google consent, configured redirect registration, production email delivery and real-device sign-in still require live acceptance checks.

### Google reports redirect_uri_mismatch

In Google Cloud / Google Auth Platform, open **Clients**, select the Web application client matching Flow's `AUTH_GOOGLE_ID`, and add the exact Flow URL under **Authorized redirect URIs**: `https://YOUR-FLOW-HOST/api/auth/callback/google`. For the current hosted installation this is `https://nileframe-flow.nadith.pro/api/auth/callback/google`. The scheme, hostname, port, path and trailing slash must match. Adding only a JavaScript origin or a Dashboard/Media Panel callback does not register Flow's callback. Save the client, then start a fresh Google sign-in from Flow. This is external Google client configuration; changing Flow environment variables does not update Google's allowlist. The earlier `/api/auth/google/callback` route remains accepted for requests already started before the callback-path update.


## Flow-owned passkeys

Flow stores and verifies its own passkeys using the Flow hostname as the relying-party ID. Use HTTPS in production; localhost HTTP is supported for development. Changing the Flow hostname requires enrolling a passkey for the new hostname. Dashboard and Media Panel passkeys do not become Flow passkeys automatically.

Open **Profile & security → Flow passkeys** to list, add or remove up to three credentials. Adding or removing a key requires a Flow email code and an enabled authenticator/recovery factor. Registration requires the device's user verification and a discoverable credential. Keys and removal operations remain scoped to that Flow account.

Choose **Sign in with a Flow passkey** for native device verification. Flow then requires its email code and any enabled authenticator/recovery factor, rechecks current panel access, and confirms that the credential still exists before issuing a session. Removing a key invalidates its pending sign-in. Store authenticator recovery codes privately and retain access to your verified email.

The local acceptance tests use a disposable EC virtual authenticator with genuine signed registration/assertion responses. They do not establish real-device/browser acceptance or authenticated responsive visual parity; those checks remain required.

## Pages and navigation

Workspace URLs are root pages: /overview, /transfers, /browse, /watchers, /metadata, /mappings, /library, /workers, /connections, /profile and /settings. Sign-in and recovery have /sign-in and /password-reset. The shared authenticated workspace layout retains account context across page navigation. Legacy root ?view= links redirect to the corresponding page while preserving mapping/callback query state. Unknown view values fall back to /transfers. API operations remain under /api.