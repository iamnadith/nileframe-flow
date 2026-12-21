The metadata library indexes approved Flow metadata. It groups media by normalized reference code while retaining a separate asset record for each job, upload and destination media ID. Movie and entity details return the current job status and media ID directly from the job record.

Entity identity comes from its kind, provider and provider source ID. Two performers with the same name remain separate when their source IDs or providers differ. Aliases help searching and checking approved cast membership. They never merge entities. Editing an approved cast, studio or tag removes incompatible source links when that asset is reindexed.

Automatically verified metadata can also retain an actor identity matched against its approved original-language cast. It receives an English identifier label if the provider has no Latin name. A subsequent manual approval uses the edited fields, so original provider data cannot restore a removed actor relationship.

English presentation data marked with language en and formatVersion 2 takes priority over older source text. Original names and aliases remain available. When a legacy name has no Latin display form, the interface receives its reference code or an entity kind and source ID. The library does not invent translations.

Indexing locks and fences the approved job snapshot inside a PostgreSQL transaction. A stale version cannot attach a relationship to newer metadata. Sorted transaction locks serialize shared provider identities across concurrent movies. A background pass indexes existing approvals and updates the media association after registration. Individual record failures are counted and deferred so that other records can proceed.

The administrator API exposes GET /api/library with q, kind and page parameters, GET /api/library/entities/:id, and GET /api/library/movies/:code. The parent Flow API enforces its normal administrator session. Database tables use row-level security and revoke anonymous Data API access. Run the focused local audit with node tools/audit-local.mjs --test-library against its disposable PostgreSQL fixture.
