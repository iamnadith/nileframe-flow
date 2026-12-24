# Per-field Flow and Panel audit

Read-only snapshots: 11 exact asset/upload/media bindings, 132 field checks. Matching stored values establish delivery, not semantic correctness or complete cast credits. The ten-catalog audit provides additional source evidence; unsuccessful requests are not treated as proof that a field does not exist.

| Release | Description | Caption | Cast field | Series | Director |
| --- | --- | --- | --- | --- | --- |
| FSET-335 | Not found in checked results | Not found in checked results | Stored/matched | Stored/matched | Stored/matched |
| IPTD-306 | Source text; English missing | Not found in checked results | Stored/matched | Not found in checked results | Stored/matched |
| IPTD-318 | Source text; English missing | Not found in checked results | Stored/matched | Not found in checked results | Stored/matched |
| JPDRS-1665 | Stored/matched | Not found in checked results | Not found in checked results | Stored/matched | Not found in checked results |
| JUR-944 | Stored/matched | Not found in checked results | Stored/matched | Stored/matched | Stored/matched |
| KIBD-016 | Source text; English missing | Not found in checked results | Stored/matched | Stored/matched | Not found in checked results |
| MNT-010 | Not found in checked results | Not found in checked results | Stored/matched | Not found in checked results | Not found in checked results |
| NACT-231 | Stored/matched | Not found in checked results | Stored/matched | Not found in checked results | Stored/matched |
| roe-503 | Stored/matched | Not found in checked results | Stored/matched | Not found in checked results | Stored/matched |
| URAD-056 | Source text; English missing | Not found in checked results | Stored/matched | Not found in checked results | Not found in checked results |
| WNZ-305 | Source text; English missing | Not found in checked results | Stored/matched | Stored/matched | Stored/matched |

Reference code, title, studio, label, tags, release date and runtime were present in both Flow and Panel for all eleven records. Reference-code case differences are normalized; actor names are not merged by this comparison.

Cast stored/matched does not mean complete: see the per-person gaps in cast-audit-2026-12-25.md. No compared nonblank title equals its description. Captions were not found in the checked metadata; none were fabricated or generated from a title.

JUR-944 and NACT-231 still contain the excluded technical tag LTX Crack in saved data. The deployed policy excludes it for new processing, but the old records still need an authenticated reviewed refresh/apply. This audit made no production changes.

The audit tool rejects a substituted media binding, requires both catalog passes for each reference, and reports language gaps separately. TypeScript and scoped ESLint pass; the exact-binding rejection was verified with a disposable modified snapshot.

Reproduce from local snapshots with `node --import tsx tools/audit-metadata-fields.ts <flow.json> <primary-catalogs.json> <extra-catalogs.json> <panel.json>`. Snapshot files remain ignored and contain no connection credentials.


## Repair preview follow-up

Fresh translation service checks succeeded. Regenerated candidates recover the five previously missing English descriptions for IPTD-306, IPTD-318, KIBD-016, URAD-056 and WNZ-305. Machine translations retain engine/source-hash provenance and reviewed=false; they are not claimed to be human-verified translations. FSET-335 resolves four collected source identities to English, and the MNT-010 targeted budget check resolves Saki Koto plus Ryō Natsume within 25 seconds.

The worker no longer repeats profile lookup for an exact native name already mapped to English by a trusted bilingual credit. This preserves time for genuinely unresolved names. The follow-up passes 165 Python tests and the production build at 2026-12-24T21:36:48Z.

A private repair plan binds each of the eleven previews to its existing job/asset/upload/media IDs and expected metadata version. It retains existing saved fields absent from a weaker candidate (notably JPDRS-1665 description); it is not an automatic overwrite plan. All entries remain unapplied and require review. Two descriptions, missing cast credits, four directors, six series fields and all optional captions remain unresolved by the checked evidence. Production worker reconciliation and authenticated refresh/apply remain open; a browser runtime reset did not restore authenticated browser access.
