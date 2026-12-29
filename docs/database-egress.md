# Database egress

Flow uses one four-connection PostgreSQL pool per Node process. The scheduler and API routes share it. Separate replicas and serverless instances each have a pool. Workers use the Flow API. They do not need database credentials.

Migration 0056 adds independent metadata scan versions. The first maintenance passes inspect previously saved records in batches of five. Afterward, unchanged versions no longer return their metadata for language, cast or tag checks. A new metadata version makes the record eligible again. A new lookup resets the task checks. Unresolved review candidates receive a daily fallback check. Active processing checks keep the 30-second minimum. Completed jobs become eligible for remote status and deletion checks after an hour. A backlog can extend that delay.

## Monitoring

Set FLOW_DB_TRAFFIC_LOG=1 on the Flow server to record incoming PostgreSQL protocol bytes per process. Flow logs totals on the next incoming packet after 15 minutes. Sum the logs across replicas. This excludes initial connection setup, partial intervals at shutdown, other database clients and provider-specific billing overhead. It records no SQL or values. Use tools/audit-database-egress.sql after migration to check outstanding scan batches without returning records.

A 5 GB allowance over 30 days averages about 167 MB per day across all clients. These changes do not impose a hard cap or interrupt transfers. An unexpectedly high rate should be investigated against the provider usage window and process count.

## Local measurements

Eight synthetic completed jobs each contained an extra 16 KiB in both saved metadata and candidate evidence. The four checks for language, cast, tags and processing returned 591,196 bytes per repeated pass before the changes. After migration and the initial scan, the same checks returned 1,328 bytes per pass. A separate settled call to wakeWorkerPool, reconcilePanelAccess and reconcileProcessing together returned 4,697 bytes. The measurements use PostgreSQL client socket counters with no real panel or GitHub connection. They exclude foreground browsing, user polling, active transfers and hosted network overhead.
