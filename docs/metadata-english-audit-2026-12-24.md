# English metadata audit — 2026-12-24

Flow format 6 separates actual source titles, synopses and captions. It prefers available English source text and permits machine translation of missing narrative fields, as requested. Japanese originals remain in provenance and review details; new automatic display patches contain English text only. A provider's long, descriptive film title remains its actual title. Flow does not invent a short title or use the title as a synopsis.

## Verified sample records

Read-only public responses were captured locally and parsed with Flow's worker. Translated descriptions were obtained from MyMemory and replayed only after verifying the SHA-256 of the original source text. No production media or database was changed during these checks.

| Reference | Selected title source | English title length | English synopsis length | Resolved credited cast | English genres / tags |
| --- | --- | ---: | ---: | --- | ---: |
| JUR-944 | JavMost | 215 | 594 | Mio Kuon | 15 / 15 |
| NACT-231 | JavDatabase | 246 | 463 | Rin Seo; Atsushi Hoshoda | 24 / 24 |
| SSIS-001 | R18.dev | 151 | 954 | Tsukasa Aoi; Sayaka Otoshiro; Tsukasa Hirata | 18 / 18 |

Sources: [LibreDMM](https://www.libredmm.com/), [R18.dev](https://r18.dev/), [JavDatabase](https://www.javdatabase.com/), [JavMost](https://www.javmost.ws/), [JavDB](https://javdb.com/), and [Release Index](https://releaseindex.app/). These are the verified published credits, not a guarantee of every person appearing on screen. The initial four-source sample omitted the additional JavDB male credits; fresh exact-code JavDB lookups corrected that omission. NACT-231 and SSIS-001 have no selected English series value in this combined result. A caption is sent only if a checked source actually supplies one. Missing fields are not manufactured.

JavDatabase performer profiles explicitly link native names to English names and alternate names. Rin Seo and Orin Iwata are linked aliases, not two cast members. Mio Kuon's profile corrects a poorly segmented R18 romanization. SSIS-001 has an additional unmatched JavMost spelling retained under `unresolvedCastCredits`; it is not silently made into an additional person. Provider IDs, original names, all source credits and matching evidence remain available. The implementation does not establish total cast completeness beyond those sources.

For unresolved native performer names, Flow searches Release Index with `gender=all`, then requires exactly one trusted performer result and an explicit exact native alias on that profile before using its English name. Related performers and guessed romanizations are excluded. At most 16 missing names are attempted within the shared lookup budget. The profiles for [Atsushi Hoshoda](https://releaseindex.app/performer/atsushi-hoshoda) and [Tsukasa Hirata](https://releaseindex.app/performer/tsukasa-hirata) explicitly list the corresponding JavDB native credits. The source uses Hoshoda; another catalog uses Hosoda. Flow preserves its selected source spelling and profile proof rather than silently substituting an inferred spelling.

## Source identity and English selection

- LibreDMM's exact work code and uniquely preferred DMM product establish the digital content ID. R18's compact DVD lookup alone misses NACT-231 and can choose the DVD variant of JUR-944. Flow now uses the explicitly verified preferred product. A nullable R18 DVD ID is accepted only with that product chain and an exact returned content ID; conflicting DVD IDs are rejected.
- JavDatabase's explicit DVD ID, title, credit and genre fields are parsed. Only the exact matching JavMost main card is parsed; related-release cast and generic promotional summaries are excluded. JavGuru has an independent exact-code parser but returned HTTP 403 here.
- All configured source adapters are attempted. HTTP errors remain nonfatal provider warnings. JavLibrary and JavTrailers returned 403 in the latest checks; JavBus redirected to a verification page. No challenge bypass, copied browser cookies, exposed third-party API keys or disabled TLS verification was used.
- Worker public HTTP uses installed curl with TLS validation, HTTPS-only requests, bounded bodies and deadlines. Redirects are checked against each provider's trusted hosts before following them. urllib remains available as a fallback. Standard curl requests reached sources for which this environment's urllib transport failed.
- A shared 200-second public-source budget leaves room for acknowledgement inside the 240-second metadata claim. Slow or unavailable providers consume that same budget rather than extending the claim indefinitely.
- English tags are combined across matched sources, with per-value evidence. Native originals are retained. Only tags are sent, not categories. The current panel limit is 24 tags, 128 performer names, a 255 UTF-16-unit title and 1,000 units per description/caption. Overflow remains visible instead of silently claiming a complete sync. All three sample tag unions fit.

## Translation and accuracy

Actual source English is used before invoking a translator for missing title/description/caption fields. Source-provided machine text is allowed and labelled. The fallback uses [MyMemory's public API](https://mymemory.translated.net/doc/spec.php), Japanese-to-English, with chunks below its byte limit and exact verified performer-name placeholders. Quota responses, non-English output, damaged placeholders and oversized panel fields leave the field pending. Public Google translation returned 429 during this audit and was not retried to bypass the limit.

Translations retain engine, source hash, language pair, timestamp and `reviewed:false`. A machine translation has not received human semantic verification; fluent English alone does not prove accuracy. Source text and per-field provenance are available in the review UI. Translation failures do not fail media transfers or insert Japanese as a fallback. Automatic records with English coverage gaps, tag overflow or unresolved cast identities show partial synchronization rather than a false full-sync status. Manual approvals retain their explicit behavior.

## Repair and ownership

The format-5 automatic excerpt/title-as-description behavior is removed. The full actual title is selected if it fits; longer source titles stay in evidence instead of being truncated into invented titles. Previously generated descriptions are cleared only when they exactly equal the recorded automatic title-derived value. Media Panel's three-way metadata merge continues protecting subsequent panel edits. Existing manually approved Flow records are not automatically replaced.

Migration 0015 queues older automatic/reference-only metadata, preserves active claims and leaves manual records alone. Older workers cannot downgrade a newer verified metadata record. Automatic metadata can synchronize after upload against the exact existing asset/upload/media identity without another upload. Registration and processing remain Media Panel responsibilities.

Reviewed reference projects are listed in [metadata providers](metadata-providers.md), including Javinizer Go, JavSP, AV Data Capture and JAVMovieScraper. The new parsers are independent implementations; no GPL implementation was copied. The locally launched JAVMovieScraper GUI opens, but its 2019 release's source requests failed against current sites. Installing it did not establish successful scraping.

## Verification scope

Worker parser, identity, 128-name cast, English-only output, UTF-8 translation chunking, protected names, quota failures, HTTP redirect/size/timeout and title-versus-description tests run offline. PostgreSQL integration tests exercise exact receipts, retries, edit versions, legacy repair, manual approvals and metadata-library evidence. Browser checks exercise review edits, translation evidence, asset tracing and mobile overflow. The production build runs migrations against a disposable local PostgreSQL database.

Local source checks and tests do not establish production deployment or prove every provider record is correct. Publishing the code does not mean existing production records have already been refreshed; the deployed worker and migration must run. No external metadata system can guarantee 100% completeness or translation accuracy, and Flow must retain those limitations visibly.

Final local checks: 125 Python worker tests; 25 PostgreSQL metadata-sync tests; 16 PostgreSQL library tests; 26 PostgreSQL queue/API tests; production build with disposable-database migration; scoped ESLint; desktop/mobile review, translation evidence, actor-profile links and exact-asset tracing. All passed. Local build output and the remaining disposable audit databases were placed on E: because C: was low on space; these runtime artifacts are ignored by Git. An earlier browser run started before the relocated runtime dependencies were available and failed; the final clean-start browser run passed. No production refresh was performed by these tests.
