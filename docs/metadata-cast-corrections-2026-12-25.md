# Metadata cast corrections

This release concerns metadata collection, English identity selection and saved cast evidence. Destination approval is not a prerequisite for auditing these fields.

## Proven defects

Jav321 stored repeated metadata labels but returned no cast when multiple matching rows existed. Its cast-label set also omitted separate male rows. The parser now accumulates every recognized cast row in document order, validates the exact product, deduplicates repeated credits and enforces the combined1024-credit evidence limit. Six regressions passed; this change was pushed separately as29c19d0.

Canonical English naming could depend on provider order even when two records shared an exact DMM identity: an earlier catalog spelling prevented a later verified profile name and its provenance from being selected. The worker now prefers one unambiguous verified profile name only for that exact identity. Profile provider, HTTPS host/path/ID, timestamp and length are validated. Conflicting profile names remain flagged for review; aliases and credits remain preserved. This proves a selection bug, not that a particular saved spelling was wrong.

Supplemental release-local name hashes could be counted as another confirmed person when no independent identity link existed. An unlinked synthetic Jav321 credit that collides with an independently identified cast name now stays in unresolved evidence instead of becoming another confirmed person. Verified homonyms remain separate. A finite maintenance repair requires current approved candidate proof, exact metadata/version/task-generation fences and completed synchronized media, preserves performer values and raw evidence, and queues one normal metadata-only synchronization without another lookup or reset retry budget.

## Actual data boundary

An earlier saved KIBD-016 snapshot had12 full-cast entries while its synced performer list had11. A later read-only live preflight found version7 already synchronized with11 full-cast entries after a normal refetch. The unpublished recovery did not cause that live correction; it correctly performs no change on the current record.

Fresh raw-provider checks still have not verified additional people for JPDRS-1665, IPTD-306, IPTD-318, URAD-056 and WNZ-305. There is no minimum-two assumption. Conflicting native names are not extra verified people.

Upstream Javinizer has a dedicated AVDanyu male-credit source. Its five targeted public requests returned403 challenges in this audit. An isolated strict parser prototype passes14 fixtures, but it is not enabled as a proven working production provider and does not bypass challenges. Referenced third-party dataset leads did not expose a per-release cast dataset.

## Validation

All204 Python tests passed for the final worker source. The server merge/recovery suites passed28 PostgreSQL tests, full TypeScript and scoped ESLint. The combined production build passed with35 migrations. The repository-wide regression result and deployment receipt are recorded after the final gate; these focused counts overlap and must not be summed.

Final complete repository gate:357 TypeScript/PostgreSQL tests passed, zero failures (.runtime/pg-audit-0ff6dd25-090b-497c-b3d6-e73f34830c42). No production SQL repair was performed; deployed maintenance must satisfy its normal fences.
