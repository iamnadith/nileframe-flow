# Worker locations

Open **Workers** in the Flow dashboard. Existing installations start in GitHub mode. The settings persist in the Flow database. Changing location keeps the connected GitHub accounts, limits, watcher definitions and queued files.

| Selection | Browsing | File transfers, scans and metadata |
| --- | --- | --- |
| This server | One on-demand browser | One to five transfer processes on the web host |
| External workers / GitHub Actions | One GitHub runner | Existing per-account limits |
| External workers / Local hosted | First connected session | One transfer slot per connected session |
| Both external options | First connected session, with GitHub fallback when none is connected | Local capacity counts toward demand. GitHub can handle excess work |
| All disabled | Paused | No new claims |

GitHub workers and embedded processes can return their current work after a mode switch. Disabling Local hosted revokes its temporary sessions. A disconnected or interrupted upload may wait for its claim lease before recovery. For a planned disconnect, wait for active transfers to finish. Re-enable the desired options before starting more jobs. Refreshing the page does not restart a disconnected session.

## Local hosted

1. Use the HTTPS Flow dashboard. Enable **External workers** and **Local hosted**. Clear **GitHub Actions** if every job must run on your machine.
2. Select **Add local worker**. On Windows choose **Download Windows launcher**, save Flow-Local.cmd in a private folder on a drive with enough space, and double-click it. The launcher uses Windows Package Manager to install missing Python 3.12 and Google Chrome. Review any installer prompts. The worker installs its Python packages and bundled FFmpeg and checks Chrome before registering. Keep the file private and delete it after registration.
3. Alternatively run the manual command on a trusted computer with Python 3.12, venv support, Chrome and enough temporary disk space. On Windows the command uses the Python launcher. On Linux install Chrome's system dependencies first.
4. Keep the terminal open. The session registers automatically and stops after about six hours. Press Ctrl+C to stop earlier or use **Disconnect** in the dashboard.

The command fetches the script over HTTPS from the configured Flow origin and checks the embedded SHA-256 before execution. It installs the worker dependencies into a reusable virtual environment under ~/.nileframe-flow for the manual command. The Windows launcher defaults to .nileframe-flow beside the launcher, including its temporary downloads. FLOW_LOCAL_HOME overrides the runtime directory. The command contains a private single-use pairing code valid for 30 minutes. Keep it out of shared terminals, screenshots and logs. Generate a fresh command if it expires or the deployed worker changes. No inbound port, GitHub token or database credentials are needed. Connected sessions check in every 20 seconds. A lost connection expires after 90 seconds.

## This server

Use a continuously running Linux x86-64 host with enough RAM for Chrome and disk space for concurrent files. In Coolify select the Dockerfile build pack, leave the base directory at the repository root and use the default **Dockerfile** path. Existing deployments can keep **Dockerfile.server**. For either path, configure the normal Flow runtime environment and expose the service port (default 3000). The image runs database migrations on container startup, then starts Next.js. The scheduler and Python child processes run in the same container. No additional service is required.

Alternatively, install the same Python 3.12 dependencies listed in Dockerfile.server, Chrome, FFmpeg and ffprobe alongside a normal Node deployment. Set FLOW_SERVER_PYTHON to the absolute path to the virtual environment's Python executable. Keep the workers directory in the application root. The same host must reach PUBLIC_ORIGIN over HTTPS. Start with one transfer and increase the limit only after checking disk, CPU and memory.

On Vercel use external workers. The embedded runtime requires long-lived processes. An always-on Render Docker web service or a VPS can run the optional server image. A sleeping web host cannot guarantee timely watcher scans. Each location makes its own outbound requests. A VPS can encounter the same provider restrictions as a hosted runner.
