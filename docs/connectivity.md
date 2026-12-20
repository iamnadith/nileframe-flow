# Connect another application

Nileframe Dashboard is the identity and panel directory service. The selected Media Panel controls storage, registration, processing and local authorization. Flow is one consumer of those services. Provider searches, release codes and editorial review belong to Flow.

## Discovery and account consent

Configure NILEFRAME_DASHBOARD_URL as an origin. Fetch GET /api/v1/discovery and GET /.well-known/oauth-authorization-server from that origin. Check the issuer and endpoint origins before sending credentials. Use HTTPS outside loopback development. Never follow redirects carrying bearer tokens.

For first-time enrollment, create a persistent random installation UUID. For each attempt generate an independent 32-byte random state and PKCE verifier, encode both as unpadded base64url, and bind them to the initiating session and issuer. Derive the challenge as unpadded base64url of SHA-256 over the verifier string.

Open the system browser on the Dashboard /applications/connect path with these query parameters.

| Parameter | Value |
| --- | --- |
| name | Application name shown to the user |
| instance_id | Installation UUID |
| client_type | confidential for a server, public for mobile or desktop |
| redirect_uri | Exact callback URI |
| scope | Space-separated permissions |
| state | One-time browser binding |
| code_challenge | S256 challenge |
| code_challenge_method | S256 |

Request only the scopes needed. Flow uses profile, email, panels:read, media:upload, media:metadata and offline_access. A user chooses selected panels or all eligible panels. All includes future eligible memberships. Losing access takes effect on the next protected operation even when a local list still shows the panel.

At callback, reject an expired or mismatched state or issuer and consume the state once. Submit code, code_verifier and redirect_uri as form data to POST /api/v1/applications/enrollment. Save clientId and any returned clientSecret on the server. Public clients must never embed a shared secret. Use operating system secure storage for native tokens. On subsequent sign-ins use the discovered authorization and token endpoints with a new state and PKCE pair. Serialize refresh requests and replace each rotated refresh token atomically. After an ambiguous refresh result, reconnect instead of reusing a consumed token.

## Work with a panel

Use the Dashboard bearer token on GET /api/v1/me and GET /api/v1/panels. Choose a returned installation ID and its associated origin. Preserve that pairing for the entire transfer. The following paths are relative to the selected Media Panel under /api/v1/integrations. Send Authorization with the bearer token and X-Nileframe-Installation with the installation UUID. Send X-Nileframe-Generation for mutations against an existing upload.

| Method and path | Purpose |
| --- | --- |
| GET /capabilities | Read the supported fields and contract |
| GET /session | Check local eligibility. A 428 response includes a local approval URL. Verify its origin and open it in the browser. |
| POST /uploads | Bind assetId, workId, generation, sha256 and the immutable upload descriptor |
| GET /uploads/{id} | Reconcile storage, media ID and processor status |
| POST /uploads/{id}/parts | Obtain a short-lived storage PUT grant for one part |
| POST /uploads/{id}/completion | Submit ordered source part receipts |
| POST /uploads/{id}/registration | Request normal panel registration |
| PATCH /uploads/{id}/metadata | Apply a revision-checked patch with requestId, provenance and projectData |
| GET /uploads/{id}/events?after=0 | Read up to 200 events after an exclusive cursor |
| DELETE /uploads/{id} | Cancel an eligible pending upload |

Transfer bytes directly to the signed storage URL without the Dashboard authorization header. Require exact part lengths and retain multipart ETags. A declared SHA-256 is a client assertion. The panel reports checksumVerifiedByPanel separately. A successful registration and a ready processor are separate milestones.

For recovery, keep the original work, asset and upload UUIDs. A replacement worker advances the generation. A pending upload receives a new object key so a late PUT from the old worker cannot overwrite it. Configure storage lifecycle cleanup for abandoned multipart uploads. Completed objects retain their keys. Preserve independent panel edits when merging later changes. Never select a media row by title, filename or reference code.
