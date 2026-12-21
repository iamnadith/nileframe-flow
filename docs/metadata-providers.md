# Verified metadata sources

Flow uses independent parsers for public provider responses. The following projects were reviewed for provider contracts and identity handling. Their GUIs and complete toolchains were not installed or executed. The live tests below exercise the provider endpoints, alongside Flow's own offline parser tests.

| Reference project | Inspected revision and evidence | Result used by Flow |
| --- | --- | --- |
| [Javinizer Go](https://github.com/javinizer/javinizer-go/tree/e43675edc301b35c2f59adb217268076512a3cd6/internal/scraper/r18dev) | e43675ed, R18.dev resolver and metadata mapping. The DVD lookup and combined JSON endpoints expose explicit English fields, romanized performer names and durable entity IDs. Its resolver documents ambiguous or absent DVD IDs. | Use R18.dev first and require the combined record's DVD ID to equal the requested reference. A content ID returned by search alone is insufficient proof. |
| [JavSP](https://github.com/Yuukiy/JavSP/tree/c4cfe61188234dd24c75b53b42b054327fef3e58/javsp/web) | c4cfe611, JavLibrary and JavDB provider modules and separate genre mappings. | Keep source identity and localized taxonomy separate. Do not infer English from a Chinese or Japanese provider field. |
| [JAVMovieScraper](https://github.com/doctord1501/javmoviescraper/tree/2099948d716a61166bd4a4ae0bfffc43b4e77f18) | 2099948d, Java provider profiles for JavBus and JavLibrary. This older application is a reference for source-specific parsing, rather than a hosted metadata API. | No implementation code was copied. Flow retains field provenance and validates the reference independently for every source. |

## Live verification

Read-only checks in this environment produced the following results. Availability and records can change.

| Source | Checked behavior |
| --- | --- |
| R18.dev | SSIS-001 and IPX-535 returned matching DVD IDs and explicit non-machine English titles, romanized names and entity IDs. JUR-944 returned a null DVD ID and a non-English machine title. Flow rejects that record for JUR-944 instead of guessing from its content ID. |
| JavDB | Exact-code search and detail checks worked for SSIS-001 and JUR-944. The English locale returns English taxonomy. Some proper names and titles remain in their original language. Stable actor, maker, director, series and tag facet links are retained. |
| JavBus | The checked public response lacked a recognized detail record. Its failure is reported, and it is only attempted when the preferred sources return nothing. |
| JavLibrary | The checked English search returned HTTP 403. It is not enabled as a fallback and no access challenge bypass was added. |

JUR-944's checked JavDB record had a suspected physical-edition title. Flow preserves the source title and marks it for review. It does not turn that product description into a guessed canonical film title.

Run the audit with the worker's Python environment after installing its dependencies.

~~~powershell
& ../UAV-Downloader/.venv/Scripts/python.exe -X utf8 tools/audit-metadata-providers.py SSIS-001 JUR-944
& ../UAV-Downloader/.venv/Scripts/python.exe -X utf8 workers/test_worker.py
~~~

The audit prints reference matches, field names, provider names, counts and language flags. It does not download media or images, reproduce source titles, approve metadata, or modify production data.

## English presentation and linked records

One merged candidate uses provider multi-source. Each field's provenance retains the actual provider, exact reference, source URL and fetch time. Originals stay in projectData.original and projectData.originals. Presentation records the requested English language, format version 2, missing fields and review notes. A missing verified English title displays the reference code. Proper names are romanized only when a provider supplies a verified alias. There is no automatic translation of source narratives. A partial provider response preserves previously verified English fields instead of replacing a known English title with the reference-code fallback. Partial cast or tag lists remain flagged until a source supplies a complete English list.

Actors, studios, directors, labels, series and tags use projectData.entities records. Each has a provider, kind and durable provider ID or canonical facet identity. Records from different providers are not merged merely because their names match. Missing names remain identifiable through their original name and source ID.
