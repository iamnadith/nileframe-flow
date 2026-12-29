# Full Chrome desktops

Flow can launch an isolated Chrome workspace through [Kasm Workspaces](https://docs.kasm.com/docs/reference/developer-api). The desktop opens in its own tab with Chrome navigation, keyboard, mouse and multiple tabs. The browser runs on a Kasm agent. It has a separate profile and network from Flow transfer workers. Completing a challenge there cannot authorize a different worker.

## Configure the host

1. Use a Kasm Workspaces installation reachable from the Flow server and your browser over trusted HTTPS. Enable the Chrome container workspace with the standard browser controls visible. Use an isolated agent network with no access to worker credentials, host mounts, internal services or cloud metadata.
2. Enable anonymous API sessions for the Chrome workspace. Set Kasm idle and maximum session timeouts and a workspace quota. Use temporary profiles. Flow cannot clean up a remote desktop after its own sign-in expires.
3. Create dedicated server API credentials for requesting, checking and destroying sessions. Store them only in the Flow server environment. Set these four values and restart Flow.

~~~dotenv
FLOW_KASM_ORIGIN=https://desktop.example.com
FLOW_KASM_KEY=
FLOW_KASM_SECRET=
FLOW_KASM_CHROME_IMAGE=
~~~

Use the exact origin without a trailing slash and the Kasm workspace image ID. Keep credentials out of Git, browser settings and runner environments. Apply migration 0059 through the normal Flow startup migration process.

## Use

Open Workers and select **Start new desktop**, then **Open or resume in new tab**. Each new desktop uses a separate workspace. Reopening requests a fresh connection to the same desktop. Only the Flow sign-in that created it can reconnect. Flow supports three concurrent records per sign-in. The Kasm server controls resource quotas across sign-ins.

Use **Stop** before signing out to discard a session. Closing the tab alone leaves it available for reuse until Kasm expires it. If a launch times out, inspect the Kasm session list before retrying. **Forget** removes only the Flow record after one minute. It never shuts down a remote session.

The worker input test and the verification viewer remain separate. No GitHub Actions, server or local worker desktop is shared with the full Chrome workspace.
