// An old reservation still consumes capacity, but only a worker enrolled for
// the current repository/budget can satisfy demand for a browsing worker.
// Aliases d (dispatches) and a (accounts) are shared by both guarded queries.
export const currentBrowseDispatchSql=`d.kind='dispatch' AND d.purpose='browse' AND d.state<>'completed'
  AND a.enabled=1 AND a.state='ready' AND a.capacity_protocol=1
  AND d.repository_id=a.repository_id AND d.capacity_protocol=1
  AND d.admission_sha IS NOT NULL AND d.runner_slots<=a.runner_slots`;
