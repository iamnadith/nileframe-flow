# Metadata systems and authored mappings

Open **Metadata → Mappings → New mapping**. Choose a destination panel, name the preset, select its system, and add the source/destination field pairs to synchronize. Nothing is selected automatically.

- **JAV release lookup** uses the video's verified Release identifier and the selected catalog providers. It does not infer a JAV identity from an unrelated source-page title.
- **Source webpage** collects credited metadata from the exact video page on HQPorner, JOSPorn, JoysPorn, RexPorn or FullPorn. It does not run JAV catalogs.
- **Choose by source type** explicitly enables both routes, using the selected JAV providers for JAV releases and exact-page collection for those five sources.

The destination catalog comes from the connected Panel's capabilities and enabled video-compatible custom groups. Flow does not create Panel groups. A Panel that does not advertise whether Reference is enabled cannot offer Reference as a safe mapping destination; Release remains available inside Flow and as a source for an existing custom group. Visibility controls are not guessed from fetched metadata.

Fields include title, separate description and caption, performers, tags/genres/categories, studio, label, director, series, release date/year, source runtime and duration in minutes where evidenced. Only authored destinations are synchronized. Missing values preserve Panel values. Unsupported values stay in Flow with a warning; Flow does not silently truncate a large cast to fit a smaller custom-group limit. An explicit per-media custom-group edit overrides the fetched value only when that group is part of the selected mapping, including an explicit empty-list clear.

Select one preset per destination in each transfer configuration. The standalone browser and manual URL/local-file forms also require a preset. Watchers save a preset for future discoveries. Their existing baseline, manual start/stop and file identities are retained.

Each new job stores the complete preset revision. Editing or deleting a preset does not rewrite queued jobs. Presets referenced by a configuration or watcher must be reassigned before deletion. To explicitly change an existing media's mapping, open its Metadata review and use **Metadata mapping**. This uses both metadata and mapping revision guards; a concurrent lookup or stale editor cannot replace a newer choice.

The first lookup can run automatically. Later refetches remain manually triggered. Verified metadata updates synchronize through the saved mapping without another per-field approval. Native credited names and provenance remain available for review; no additional performers or descriptions are invented when a source does not credit them.

Old jobs without a selected mapping cannot push inferred field destinations. Assign a preset through review. Old watchers require a mapping before starting; their missing mapping does not create runner demand. Existing registered media, uploads and file progress are preserved.

The main Transfers page shows saved configurations and the global paginated queue. Opening a configuration shows only its own linked transfers. Registration ends the transfer; processing and metadata statuses remain separate.
