# Source metadata and local verification

Each direct source reads the selected detail page. Structured Movie and VideoObject records supply name, description, actor, genre, productionCompany, duration and uploadDate when present. The worker also reads page headings, Open Graph titles, descriptions, duration markup and publication labels. An upload date is separate from a release date. Missing fields stay absent. The mapping editor lists source names for conditional fields.

| Site | Additional field locations | Live sample fields beyond title | Sample resolutions |
| --- | --- | --- | --- |
| HQPorner | Actress, category, clock and calendar links | Detail blocked | Unverified |
| JOSPorn | Story description, Pornstars line and known category links | Description, performers, tags | 720, 480, 360, 240 |
| JoysPorn | Models, pornstars, tags and Duration under video info | Description, tags | 1080, 720, 480, 240 |
| RexPorn | Pornstar, videos and channel links under info_v | Description, performers, tags, studio | 720, 480, 240 |
| FullPorn | Models, categories, sites and description in the detail block. Leading source credits can be removed with originalTitle retained | Performers, tags, studio | 2160, 720, 480 |
| Porn00 | Star, category and tag links | Description, performers, tags | 720, 360 |
| FullPorner | Pornstar and category links in video info | Description, performers, tags | 1080, 720, 480 |
| CzechVideo | Story credits, tags and runtime | Description, tags | External only |
| PornHD8K | Movie actors, categories and runtime | Description | External only |
| JAV.guru | DVD ID, ID code, actress, studio label, genres, synopsis, release date, series and director | Interactive verification required | External only |

The eight successful samples passed home, category, search, distinct second page, thumbnail decode and detail checks. Each of the 19 listed resolutions returned HTTP 206 and an MP4 ftyp header on a short range request. These checks do not establish complete downloads, hosted execution or uploads. HQPorner initially returned 64 categories and 45 items, then blocked access. All ten detail dialogs passed a headless React test using synthetic data.

## JAV release metadata

JableTV, MissAV and SupJav retain native browsing. Their detail pages contribute structured fields, actor names, video tags, genre and maker links when the page identifies the same release. The source URL must match the job. The release lookup uses selected catalogs and existing release conflict, language and review rules. Source evidence is retained with provider data. A field can be missing even when the page is accessible. Scoped repairs keep their existing provider restrictions.

JAV.guru has a source preview and a separate release supplement. An explicit, unambiguous ID is required. JavBus and JAV321 can fill gaps within an eight-second lookup budget. The dialog prefers the source fields. It does not offer a transfer for an external player.

Live JableTV and MissAV listings returned 24 and 12 results respectively. Both HTTP detail requests returned 403 and browser retries timed out. SupJav reported blocked mirrors. Native field extraction, mismatched codes, JAV.guru enrichment, and exact URL binding were tested offline. Live enrichment remains unverified.

Run tools/audit-reference-sources.py with the worker interpreter for fresh provider checks. Use --probe-bytes 65536 to exercise bounded download startup at the lowest quality. The script does not authenticate a user or solve verification prompts.
