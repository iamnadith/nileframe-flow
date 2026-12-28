-- A destination may use distinct authored presets for distinct source sites.
-- Keep each referenced profile protected from deletion without changing jobs'
-- immutable snapshots or the configuration/job identity relationships.
ALTER TABLE transfer_configuration_metadata_mappings
  DROP CONSTRAINT transfer_configuration_metadata_mappings_pkey,
  ADD PRIMARY KEY(configuration_id,panel_id,profile_id);
