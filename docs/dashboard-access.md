# Dashboard sign-in and panel access

Flow has one local administrator for setup, recovery and infrastructure. People using Dashboard sign in with their own Nileframe identity. A Dashboard administrator who signs in this way still gets a panel-scoped Flow account.

## Connect an installation

1. Set up Dashboard with its own authentication URL, session secret and database URL. Follow the variable names in the installed Dashboard release. The standard release uses `AUTH_URL`, `AUTH_SECRET` and `DATABASE_URL`. The isolated configuration release uses `DASHBOARD_AUTH_URL`, `DASHBOARD_AUTH_SECRET` and `DASHBOARD_DATABASE_URL`. Keep the secret stable across replicas. Configure mail delivery and Google in Dashboard if you use them. Register the Google callback at the Dashboard origin plus `/api/auth/callback/google`. Passkeys are registered and verified on Dashboard.
2. Configure Media Panel and Flow with the same `NILEFRAME_DASHBOARD_URL`. Give each service its own database and secrets. Use the public HTTPS Flow origin for `PUBLIC_ORIGIN`. Internal hostnames and alternate callback domains will fail the origin checks.
3. In Media Panel, set the canonical **Panel URL** before building. For a URL change, rebuild the panel, verify its Dashboard connection and sync again. In **Nileframe Access**, connect the panel and sync users. In Dashboard, verify the installation and each user's matching or linked panel identity. Users can review their links in **My Panels**.
4. In Flow, create the local administrator using the installation key. Open **Connections** and choose **Connect Nileframe**. Check the application, origin and panel selection in Dashboard, then approve. Flow handles registration and stores its credential encrypted. Keep the existing encryption key and database across upgrades.
5. As a Dashboard owner or administrator, open **Flow access** and select the installation. If your Dashboard has **App access**, select the Flow application and choose **Flow rules**. The direct path to the rules is `/?view=flow&rules=1`. Allow one user on one panel, one user on all eligible panels, or all eligible users of a panel. Confirm the Flow domain before granting access. Only registered server applications with the expected permissions and a single exact `/api/connect/callback` qualify.
6. On Flow’s sign-in page, enter your email and choose **Continue**, use one of the enabled providers or choose **Use an existing Dashboard session**. Select the panels you want to authorize, or choose **All accessible panels** to include future qualifying memberships. Open **Connections → Verify access** and approve the requested permissions in the local panel. You can also open **Profile → Connections → Connected applications** in Media Panel to review or revoke this approval later.

## Sign-in and recovery

The email form opens directly in Flow. **Continue** uses the same account lookup as Dashboard. **Use an email code** requests the email path explicitly when delivery is configured. Dashboard receives the browser form directly and handles passwords, code verification, password recovery, Google and the passkey prompt. Passwords and codes for Dashboard accounts never go to Flow. Flow asks Dashboard which providers are enabled and hides passkey sign-in in unsupported browsers.

**Connections** shows whether you authorized selected panels or all accessible panels. Open **Panel sign-in methods** under a panel to see the intersection of its enabled methods and your enrolled methods. Each site keeps its credentials. A panel that has not synced method availability reports that explicitly. Unchanged membership syncs use a conditional request when both services support it. Forward the `ETag` and `If-Match` headers through your proxy.

Allow top-level form navigation to the trusted Dashboard origin if you apply a custom Content Security Policy. Forward the original host, protocol and Origin headers. Keep the exact callback path on Flow. The browser must be able to reach the public origins of all three services. Older Dashboard releases without direct form support can still show a separate sign-in step.

When no installation or grant exists, use the local administrator, complete steps 4 and 5, then select **Check Dashboard sign-in**. On a connected installation, **Local administrator** opens the recovery form.

## How access changes

- Each Flow request checks the current Dashboard grant, account and eligible panel memberships. Concurrent checks for the same grant share one in-flight request. A matching block overrides all allows. Changing a rule for the same user and panel replaces that rule. Removing a block can expose another matching allow.
- Flow rechecks grants when a worker claims a transfer, watcher scan or metadata lookup. A disconnected destination stops requesting workers for member work. The local administrator can still run source-only metadata lookups offline. A temporary access check failure defers work without charging a transfer or lookup attempt. Use **Sync panels** after restoring a missing membership.
- A usable panel needs an enabled, synced installation, an unambiguous verified membership, a local admin or superadmin role, a matching Flow allow, no matching block, and inclusion in the user's authorization. A Flow rule cannot create a panel account or elevate a role. A panel administrator can block an application on that panel for everyone.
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

When Flow email verification is configured, its sign-in options load from local runtime and application settings without contacting Dashboard. Google and passkey buttons use Flow-owned authentication. The collapsed first-time setup/recovery section has one **Connect Media Panel account** action; selecting it starts the verified Dashboard-mediated panel link. Displaying that action does not authorize an account, and a disabled remote application is refused when linking starts. Successful sign-in and every protected request still require live eligible panel access. Installations without Flow email configuration retain the existing panel sign-in recovery flow.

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
