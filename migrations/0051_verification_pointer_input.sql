ALTER TABLE browser_verification_inputs DROP CONSTRAINT browser_verification_inputs_kind_check;
ALTER TABLE browser_verification_inputs ADD CONSTRAINT browser_verification_inputs_kind_check
  CHECK(kind IN ('click','key','move'));
