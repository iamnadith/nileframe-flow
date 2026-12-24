# Repeated workspace and browsing database failures

User reports remain open: browsing timeout and workspace connection-interrupted messages recur in production. A successful health request is insufficient to close them.

Found a recovery coverage gap: browsing runner/catalog/page reads, video Library and metadata preferences were outside the safe retry allowlist. Database deadlines retired the pool but did not mark the response for read recovery. Connection failures taking four seconds or more also skipped recovery. These named local reads now allow one retry on the fresh pool for tagged failures within ten seconds, fitting the client's 25-second read budget for the normal eight-second query deadline. POST requests, OAuth callbacks and dispatch operations are not replayed.

Checks: four read-recovery tests pass, including POST exclusions, cancellation, bounded retries and browsing timeout recovery. Eight isolated PostgreSQL tests pass, including real lock timeout followed by successful browsing recovery, interrupted sockets, queued queries, rollback and no replay. Windows cold connections exceeded the former 150ms/500ms fixture deadlines; fixture deadlines are now two seconds for queries and three seconds for transactions, still below production limits, with bounded assertions retained.

This closes a demonstrated recovery gap. It does not establish the root cause of every production disconnection or guarantee continuous database availability. A read-only production snapshot showed no blocked sessions and page queries completing in roughly three to four seconds. Repeated production request-path observation and authenticated browsing verification remain required.

## Watcher and active transfer follow-up

A later live snapshot contained 20 jobs: three completed, five running and twelve queued. Five records retained `database_connection_interrupted`, including one reclaimed running record. These are not all failed transfers. The three earlier reference records now have matching synced versions and status synced; newer jobs still require recovery verification.

Found two mutation issues: operation-lease cleanup could replace an already committed response with a database error; watcher controls updated enabled state and linked job pause state separately. Cleanup now logs failure without masking the action result (its lease expires normally), and watcher control performs both changes in a transaction. A successful new claim clears the prior attempt error; prior release events remain in Trace. The PostgreSQL API suite passes 30 tests, including injected cleanup failure and trigger-induced watcher pause failure proving rollback. This is not proof every upstream HTTP 502 is caused by these paths.

Reference-code mismatches were also observed in the supplied queue: explicit codes in titles differ from inferred DM codes. Those require a separate inference audit before enrichment is trusted. Do not merge or repair records solely by reference code.
