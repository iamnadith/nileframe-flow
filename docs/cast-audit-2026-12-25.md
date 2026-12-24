# Current cast audit

A read-only production snapshot contains eleven registered media. Metadata versions equal synchronized versions for each record; this proves version delivery, not cast completeness.

| Reference | Synced names | Stored cast identities | Finding |
| --- | ---: | ---: | --- |
| FSET-335 | 4 | 6 | Older saved reconciliation includes aliases and two unresolved native credits. New alias code has not been silently applied. |
| IPTD-306 | 1 | 1 | Collected catalogs credit one person. Additional credits remain unverified. |
| IPTD-318 | 1 | 1 | Collected catalogs credit one person. Additional credits remain unverified. |
| JPDRS-1665 | 0 | 0 | No cast evidence collected; synced is a delivery status, not a completeness claim. |
| JUR-944 | 2 | 2 | Fresh AV Checker exact-work cast matches the two stored identities. |
| KIBD-016 | 10 | 10 | Ten English credits retained. This does not establish that all actual participants were publicly credited. |
| MNT-010 | 1 | 2 | Native credited identity 夏芽涼 retained in evidence but absent from English sync. |
| NACT-231 | 2 | 2 | Fresh AV Checker exact-work cast matches the two stored identities. |
| ROE-503 | 2 | 2 | Fresh AV Checker exact-work cast matches the two stored identities. |
| URAD-056 | 1 | 1 | Collected catalogs credit one person. Additional credits remain unverified. |
| WNZ-305 | 1 | 1 | Collected catalogs credit one person. Additional credits remain unverified. |

Fresh AV Checker probes returned 404 for seven other exact-work URLs; IPTD-306 timed out. That provider cannot currently fill all missing credits. No new lookup or synchronization was triggered in production by this audit.

MNT-010's unresolved identity has a matching English Wikidata entity, [Ryō Natsume / Q11430122](https://www.wikidata.org/wiki/Q11430122), with exact Japanese native name and FANZA ID 21102. This is a candidate generic identity-provider integration, not permission to join people by approximate romanization. It needs bounded exact-name/native-property matching, ambiguity rejection, source evidence and offline tests before use. Discovery has not yet changed live metadata.

The audited enrichment function attempted at most sixteen unresolved native names per task and only called ReleaseIndex at that stage. Its follow-up now tries Wikidata after ReleaseIndex, requiring exact native-name evidence, human identity, explicit adult-performer occupation and one unambiguous result across a complete bounded search. MNT-010's missing identity resolved live to Ryō Natsume / Q11430122 using that implementation.

The silent sixteen-name cutoff is removed. Every encountered unresolved native identity is either attempted or explicitly deferred when the task budget ends; each provider attempt is capped at ten seconds within the existing overall deadline. Failed and deferred outcomes retain native identity and reason. No new automatic task loop is introduced. Library sanitization retains Wikidata name provenance and bounded lookup outcomes, with eighteen PostgreSQL Library tests passing. All 162 Python tests and the final production build passed (2026-12-24T21:14:50Z). Existing saved metadata has not yet been refetched/applied in production; the other cast gaps remain open.

Do not infer additional names merely to reach a minimum cast count. Separate public credited cast, unavailable credits, identity translation gaps, alias conflicts and synchronization status in the follow-up implementation.

Separately, Panel deployment 8830076321 for Docker-context fix 213a37c9 reports success. A subsequent read-only database check on nileframe.nadith.pro found the identity schema installed, trigger enabled (`O`), and 165 sparse numeric reservations. This is installation evidence, not a destructive production non-reuse test; concurrency/deletion/rollback proofs remain the disposable PostgreSQL tests.
