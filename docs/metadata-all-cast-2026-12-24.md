# All-gender cast coverage — 2026-12-24

This format-7 update supersedes the JUR-944 one-credit result in the earlier English metadata audit. The previous source set omitted a published male credit. It did not establish a complete cast.

## Root cause and checked references

The raw JavDB JUR-944 detail page lists only Mio Kuon. Flow's English-name lookup resolves already discovered credits; it cannot discover an actor omitted by every configured release source. Flow had no AV Checker or AV男優Wiki release adapter.

The independently inspected Javinizer Go revision `e43675ed` routes explicit male rows away from its `Actresses` field (`internal/scraper/javdb/javdb.go`, dispatchCast). JAVMovieScraper revision `2099948d` selects DMM `article=actress` links in `DmmParsingProfile.scrapeActors`. Those are actress-oriented source contracts, not evidence of an exhaustive cast. No implementation from those projects was copied.

[AV Checker's JUR-944 work record](https://av-checker.com/work/jur-944/) explicitly credits Mio Kuon and ニック. Its linked co-star page repeats that pairing. The [Nick profile](https://releaseindex.app/performer/nick-2017-score) explicitly associates the English name Nick with ニック and the Army alias. AV Checker's records are community catalog assertions, not an official guarantee of every on-screen performer.

## Changes

- Add AV Checker as a supplementary release-credit provider. Require exactly one matching work code and one cast block. Read both male and female columns, stable actor/actress profile paths, base names and aliases. Exclude rankings, recommendation cards, counts, videos and comments. Reject missing/ambiguous work identity and external credit links.
- Read all recognized JavDB female, male and combined cast rows. Do not apply the reference projects' actress-only exclusion. Duplicate credits converge through the existing source IDs and verified identity evidence.
- Use the existing all-gender English-profile search for newly discovered names. No special case or hardcoded Nick credit was added. Unresolved names remain in the original cast graph and produce an English coverage warning instead of invented names.
- Allow the new provider in authenticated metadata validation, library indexing and source links. Credit and English-name proof remain separate: the work source establishes the credit; the explicit profile alias establishes the English name.
- Bump automatic presentation format to 7. Migration 0016 queues older automatic/reference-only records, preserves manual approvals and live claims, and does not reupload media. Version fencing prevents an older worker from replacing the newer cast record.
- A same-version result that omits established source identities or reduces the English performer list retains the previous verified snapshot and flags identity review. Bounded retry/backoff applies. Explicit manual approval is the route for intentional credit removal; source outages do not silently remove cast.

## Local source validation

Combined captured release responses, fresh supplementary work responses and explicit English profile evidence now produce:

| Reference | English credited performers | English genres / tags |
| --- | --- | ---: |
| JUR-944 | Mio Kuon; Nick | 15 / 15 |
| NACT-231 | Rin Seo; Atsushi Hoshoda | 24 / 24 |
| SSIS-001 | Tsukasa Aoi; Sayaka Otoshiro; Tsukasa Hirata | 18 / 18 |

The original source-text hashes were checked before replaying the already fetched English descriptions. Titles, descriptions and genres are preserved. SSIS-001 still has a source spelling needing identity review and no selected English series value. NACT-231 has no selected series value. Caption absence remains explicit. No production database or media was modified by these local checks.

Offline regression cases cover both genders, separate JavDB male/female rows, related-card contamination, ambiguous/wrong codes, untrusted credit links, source order, alias merging, missing English profiles and original credit preservation. PostgreSQL tests cover provider acceptance and synchronization to the exact existing asset, old/same-version downgrade prevention, migration/manual-edit safety and linked name provenance. Build and browser checks remain separate from production deployment verification.

Final checks passed: 132 offline worker tests; 30 PostgreSQL metadata-sync tests; 16 PostgreSQL library tests; 26 PostgreSQL queue/API tests; production build with migration on a disposable PostgreSQL database; scoped ESLint; and desktop/mobile review, source-link and exact-asset tracing checks. A fresh HTTP request through the new adapter returned JUR-944's two explicit credits with separate stable female/male profile identities. The deployed production refresh has not been verified.
