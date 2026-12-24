# Repeated workspace and browsing database failures

User reports remain open: browsing timeout and workspace connection-interrupted messages recur in production. A successful health request is insufficient to close them.

Found a recovery coverage gap: browsing runner/catalog/page reads, video Library and metadata preferences were outside the safe retry allowlist. Database deadlines retired the pool but did not mark the response for read recovery. Connection failures taking four seconds or more also skipped recovery. These named local reads now allow one retry on the fresh pool for tagged failures within ten seconds, fitting the client's 25-second read budget for the normal eight-second query deadline. POST requests, OAuth callbacks and dispatch operations are not replayed.

Checks: four read-recovery tests pass, including POST exclusions, cancellation, bounded retries and browsing timeout recovery. Eight isolated PostgreSQL tests pass, including real lock timeout followed by successful browsing recovery, interrupted sockets, queued queries, rollback and no replay. Windows cold connections exceeded the former 150ms/500ms fixture deadlines; fixture deadlines are now two seconds for queries and three seconds for transactions, still below production limits, with bounded assertions retained.

This closes a demonstrated recovery gap. It does not establish the root cause of every production disconnection or guarantee continuous database availability. A read-only production snapshot showed no blocked sessions and page queries completing in roughly three to four seconds. Repeated production request-path observation and authenticated browsing verification remain required.

## Watcher and active transfer follow-up

A later live snapshot contained 20 jobs: three completed, five running and twelve queued. Five records retained `database_connection_interrupted`, including one reclaimed running record. These are not all failed transfers. The three earlier reference records now have matching synced versions and status synced; newer jobs still require recovery verification.

Found two mutation issues: operation-lease cleanup could replace an already committed response with a database error; watcher controls updated enabled state and linked job pause state separately. Cleanup now logs failure without masking the action result (its lease expires normally), and watcher control performs both changes in a transaction. A successful new claim clears the prior attempt error; prior release events remain in Trace. The PostgreSQL API suite passes 30 tests, including injected cleanup failure and trigger-induced watcher pause failure proving rollback. This is not proof every upstream HTTP 502 is caused by these paths.

Reference-code mismatches were also observed in the supplied queue: explicit codes in titles differ from inferred DM codes. Those require a separate inference audit before enrichment is trusted. Do not merge or repair records solely by reference code.

## Media Panel comparison and read-only pooler experiment

Inspected Media Panel `src/platforms/postgres.ts`: it uses pg, a global pool registry, 60-second idle sockets for Supabase transaction pooling, per-client release and one pre-statement retry for a recognized Supavisor authentication timeout. Flow uses postgres.js with 20-second idle sockets and whole-pool retirement on timeout/connection failure. No Media Panel files were changed.

Ran five sequential rounds of five concurrent read-only resource transactions against the same supplied Flow pooler, first using Flow's existing database adapter and then pg with four clients, verified TLS and a 20-second query limit. Each transaction explicitly used READ ONLY. Flow completed 24/25; diagnostics stalled at 20,013ms in round three. The pg comparison completed 25/25, with warm resource transactions roughly 0.6-1.6 seconds in the final round. No blocked sessions appeared in completed snapshots. Logs are ignored runtime artifacts and contain no connection credentials.

This small non-simultaneous comparison supports testing the Media Panel pool design in Flow; it does not prove pg alone eliminates every production failure. Required next acceptance: retain API behavior, transaction atomicity, numeric conversion, bounded deadlines, per-client destruction and no uncertain-write replay, then rerun fault injection and sustained mixed request/worker traffic before declaring the incident resolved.

## Runtime pg adapter implementation

Flow runtime now uses pg with four clients (as selected by the HTTP adapter), warm 60-second idle connections, verified TLS, unnamed queries and a reserved client for each transaction. A deadline destroys only its checked-out client; late acquisitions are discarded, and a known Supavisor authentication timeout can retry acquisition before any SQL is sent. Transactions and uncertain commits are never replayed. The postgres.js `connect` helper remains for migrations and isolated fixture administration.

Validation: nine database fault tests pass, including a new assertion that a healthy socket retains its backend PID when another socket times out. Thirty PostgreSQL API tests pass. The new runtime adapter also completed all 25 transactions in the same five-round read-only production pooler experiment; final warm responses were approximately 0.6-1.5 seconds. This remains a bounded test, not proof of incident closure. Build/deployment and ongoing live worker traffic must still be verified.

Public health subsequently confirmed release `pg-client-pool-title-reference` with database ready. A later read-only live snapshot showed three currently running uploads with null errors: 754,974,720 / 1,314,419,510 bytes, 1,912,602,624 / 2,981,824,375 bytes and 469,762,048 / 996,845,580 bytes. Their leases and update times were current. A fourth job had completed all 1,196,875,323 uploaded bytes and reached registered processing. Older failed attempts remain and have not been automatically restarted. This is positive progress evidence, not proof no further connection failure can occur.
