# Self-hosted background wake-up

The audit found no server startup hook. Existing queues woke through authenticated workspace requests or scheduled GitHub probes; a long-lived self-hosted server could therefore sit idle after deployment while work remained queued.

The Node instrumentation hook now starts a nonblocking maintenance cycle immediately and every 60 seconds. It does not await GitHub/network operations before server readiness. One process-local scheduler is retained across bundle reloads; cycles cannot overlap, the timer is unrefed, and errors are sanitized before the next retry. Setup must have an initialized operator. Panel-access and processing reconciliation have independent failure handling.

The scheduler calls the existing worker-pool controller. PostgreSQL gates, admission budgets, account limits, exact claims, metadata attempt limits and explicit watcher controls remain authoritative. This control loop does not download or upload video bytes. No session is minted, no API authentication is bypassed and no new credential or duplicate domain setting is required.

Instrumentation and API routes use the same process-global four-connection PostgreSQL pool. Missing configuration does not instantiate a pool, and database URL changes require a process restart. Existing optional OAuth/environment settings are read when building each runtime environment.

The hook is excluded from Edge, production build execution and Vercel. Frozen/serverless processes cannot promise recurring timers; existing scheduled GitHub probes and request-triggered checks remain the wake-up mechanisms there.

Validation: the 50-test scheduler/runtime environment/GitHub pool regression group passed at `.runtime/pg-audit-138ddccf-087a-404b-8e41-a1be49fa5d8d`. Full TypeScript, scoped lint and production build passed. `node tools/audit-local.mjs --test-background-wake` passed against the compiled server: saved exact metadata advanced before any HTTP request or user session, no unconfigured runner was dispatched, then protected jobs returned 401 and health returned 200. All 16 three-service HTTP scenarios subsequently passed with the background loop enabled, including same-asset transfer/metadata, processing, deletion and revocation. Deployment verification remains pending at this checkpoint.

Two earlier full-audit attempts stopped at the sample worker's scratch-space safety check. Stopped disposable PostgreSQL data was removed only after checking ownership/path/shutdown state; logs were preserved. The final run retained the worker's 1 GiB free-space guard. The fixture now archives its database log and removes only its own stopped generated database by default; `--keep` preserves it.

Live follow-up: `b6198a3` deployment `8842247397` succeeded. Without a browser request, startup queued saved-text recovery and dispatched exactly one admitted runner (`51776673111`, slot 1), which completed successfully. The account remained ready with no GitHub authentication error. All eleven file transfers remained completed. URAD-056's translation was rejected with `TranslationValidationFailed`; its stored description was not replaced and no automatic validation-failure retry was scheduled. Recovery accuracy remains under investigation rather than being reported as synchronized.
