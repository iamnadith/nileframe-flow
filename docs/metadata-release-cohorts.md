# Release identity and cast repair audit

## Verified failure

A human-readable release code is not globally unique across distributors. The
2026-12-25 audit found DSAM-030 metadata mixed from two unrelated releases:

| Source | Release identity | Release date | Evidence |
| --- | --- | --- | --- |
| R18 / LibreDMM | DMM `dsam00030` | 2026-12-25 | Exact product identifier and product URL |
| AVChecker | DMM `dsam00030` | 2026-12-25 | Exact work page and decoded outgoing FANZA product URL |
| JavDB | Same current release context | 2026-12-29 | Four-day date variation; date equality alone is unsafe |
| Jav321 | AVEntertainment / Samurai Porno | 2013-01-28 | Different maker, date and credited performers |

The old aggregator admitted candidates by release code before combining cast,
fields and field provenance. That admitted the unrelated 2013 credits into the
current release. Selecting only English names later did not repair the identity
error or its provenance.

Current-release credits are independently visible on
[AVChecker](https://av-checker.com/work/dsam-030/): Shizune Tachibana and Riku
Mukai. The existing Release Index resolver matches the exact native alias to
[Shizune Tachibana](https://releaseindex.app/performer/shizune-tachibana).
[The official MOODYZ profile](https://moodyz.com/actress/detail/825801) also
publishes the corresponding native and Romanized names. These are source
credits, not an inference that every release must have two performers.

## Required boundaries

- Establish the selected product identity before person-profile enrichment,
  field selection or cast aggregation. A reference-only route does not choose
  a distributor when the same code identifies incompatible releases.
- Preserve exact verified product-ID matches across reissues and small date
  differences. Missing facts do not prove a conflict.
- Hold incompatible evidence separately. It cannot contribute names, aliases,
  tags, descriptions, provenance or later enrichment hints.
- Conflicting authoritative identities require review. Preserve prior saved
  metadata rather than replacing it with an empty record.
- Repair already saved automatic metadata through normal authenticated worker
  claims and exact asset/version checks. Preserve authored fields and Panel
  edits; never repair by editing production rows directly.
- A finite policy/identity generation must not become an endless retry or
  dispatch loop. A successful lookup does not prove every credit is published.

## Live audit baseline, before this repair

Read-only snapshots were taken on 2026-12-25. The user was adding transfers
during the audit, so these are observations at a point in time.

| Reference | Saved English performers | Observed gap |
| --- | ---: | --- |
| CLUB-949 | 1 | Female identity unresolved |
| DLDSS-604 | 2 | One additional native credit lacks a verified English identity |
| DSAM-030 | 1 | Proven cross-release collision; current female credit missing |
| FSET-335 | 4 | No saved description; canonical-name review remains |
| IPTD-306 | 1 | Source aliases differ; additional credits not yet verified |
| IPTD-318 | 1 | Additional credits not yet verified |
| JPDRS-1665 | 0 | Checked sources have not yet supplied cast |
| JUR-944 | 2 | Saved good metadata retained despite later source lookup failure |
| KIBD-016 | 11 | Large cast retained; aliases require identity-safe treatment |
| MNT-010 | 2 | No saved description; large date difference may be a reissue |
| NACT-231 | 2 | Saved fields synchronized; source review indicators remain |
| ROE-503 | 2 | Saved good metadata retained despite later source lookup failure |
| SKMJ-823 | 1 | Additional names in another source need identity verification |
| SVCAO-037 | 3 | English-looking source names still lack independent identity proof |
| URAD-056 | 1 | Additional credits not yet verified |
| WNZ-305 | 1 | Additional credits not yet verified |

Fourteen registered assets matched exact Flow asset/upload/media bindings in
the connected Nileframe Panel. Their performer fields matched the saved sync
receipts. Nonempty titles and descriptions differed; FSET-335, MNT-010 and
DSAM-030 had no saved description. This does not establish metadata completeness
or validate every source name. The full ignored runtime snapshots retain
per-provider evidence without publishing database credentials or user records.

Implementation and final validation results must be recorded separately from
this baseline. A parser test or successful deployment alone is not evidence
that a live media record has received a repaired cast.

## Repair and scheduling contract

The `release-cohort` capability is separate from older worker capabilities.
Its claim contains the selected, source-backed product identity and a snapshot
of metadata version, content hash, asset/upload/media IDs and job generation.
Claims, results and deferred approval must still match that snapshot. A stale
result cannot repair a different registration or overwrite a later edit.

The repair refetches catalogs without trusting the download page or importing
the previous mixed cast as enrichment hints. A fresh matching catalog anchor
is required. One identity/policy generation consumes one finite attempt budget;
polling cannot renew it. Ambiguous results and uncertain loss of prior credits
hold the update instead of silently changing the saved cast.

Previously verified fields from an unavailable, nonconflicting optional source
remain saved. Automatic fields can be cleared only when their original source
is explicitly quarantined. Manual fields and Panel conflicts stay protected.
The original automatic graph is retained once in a private job audit column,
excluded from normal job responses, worker claims, hints and Panel payloads.

An older runner can remain occupied with an upload after a capability upgrade.
Scoped metadata demand must be able to request one compatible runner even in
that situation. Existing occupied slots and uncertain dispatch reservations
continue counting toward capacity; no upload cancellation or per-file runner
dispatch is needed.

## Local live-source evidence

The repaired parser and aggregator were exercised against public sources, not
only fixtures. The resulting payloads also passed the server candidate checks
and safe repair merge against the saved read-only Flow snapshots:

| Reference | English cast returned | Important evidence |
| --- | --- | --- |
| DSAM-030 | Shizune Tachibana; Riku Mukai | Fresh LibreDMM anchor; AVChecker cast; unrelated Jav321 release excluded |
| CLUB-949 | Shiori Yorimoto; Kenichi Narusawa; Junkichi Kashiwagi | Fresh LibreDMM anchor; three AVChecker credits; exact native profile aliases |
| SKMJ-823 | Yuzuki Ria; Futaba Sara; Kamisaka Tomoko; Sato Meru | Fresh LibreDMM anchor; four main-article credits; bilingual linked profiles and exact filmography backlinks |

These local requests did not write to Flow or Panel. R18 was unavailable during
these checks; the independently verified LibreDMM anchor succeeded. Runtime
artifacts `live-cohort-result-*.json` and `live-cohort-merge-evidence.json` retain
the exact evidence locally. Deployment and actual Panel receipts remain
separate verification steps.

SKMJ-823 previously had three English-looking credits held outside the selected
cast. Javguru profile verification now checks its actual bilingual identity
block and a backlink to this exact release within filmography, rather than
trusting a slug, related content or name word order. Published English spellings
and aliases remain traceable to their source profiles. The four-credit live
lookup and safe server merge succeeded with R18 and AVChecker returning 404.

LibreDMM-only saved records can supply a strict repair identity containing the
exact API proof and its verified official DMM product URL. No R18 URL is guessed
or synthesized. Existing R18 identity shape and hashes remain compatible; older
AVDanyu-scoped runners continue receiving only their original R18 contract.

## Release checks

- Combined TypeScript/PostgreSQL suite: 409 passed.
- Follow-up cohort/library/privacy regressions after stale translation and
  duration projection cleanup: 41 passed.
- Worker Python suite: 260 passed, including 13 Javguru profile tests.
- Production Turbopack build and full TypeScript check: passed against disposable
  PostgreSQL with all 37 migrations applied.
- Rendered release-identity alerts and three live-source safe merges: passed.

The checks above verify the local release candidate. They do not claim that all
cast, directors or descriptions are published by providers, or that deployment
alone updates existing Panel media. The unresolved native DLDSS-604 credit and
the uncredited JPDRS-1665 cast remain explicit audit gaps.
