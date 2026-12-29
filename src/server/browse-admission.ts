// An old reservation still consumes capacity, but only a worker enrolled for
// the current repository/budget can satisfy demand for a browsing worker.
// Aliases d (dispatches) and a (accounts) are shared by both guarded queries.
export const currentBrowseDispatchSql=`d.kind='dispatch' AND (d.purpose='browse' OR d.shared_worker=1) AND d.state<>'completed'
  AND a.enabled=1 AND a.state='ready' AND a.capacity_protocol=1
  AND d.repository_id=a.repository_id AND d.capacity_protocol=1
  AND d.admission_sha IS NOT NULL AND d.runner_slots<=a.runner_slots`;

// Browser reservations remain exclusive until GitHub confirms completion. Only
// the runner admitted at the currently verified commit can claim new work.
export const browseReleaseSql='d.admission_sha=a.workflow_sha AND a.worker_version=?';
export const isHosted=(account:string)=>account==='flow:server'||account.startsWith('local:');
export const admittedServerBrowseSql=`EXISTS(SELECT 1 FROM accounts a JOIN worker_credentials w ON a.id=w.account_id
  WHERE a.id=? AND w.run_id=? AND w.hash=? AND a.enabled=1 AND (w.purpose='browse' OR w.shared_worker=1))`;
export const admittedBrowseRunSql=`EXISTS(SELECT 1 FROM dispatches d JOIN accounts a ON a.id=d.account_id
  WHERE d.account_id=? AND d.run_id=? AND d.state='observed'
    AND ${currentBrowseDispatchSql} AND ${browseReleaseSql})`;
export const admittedSharedBrowseRunSql=`EXISTS(SELECT 1 FROM dispatches d JOIN accounts a ON a.id=d.account_id
  WHERE d.account_id=? AND d.run_id=? AND d.state='observed' AND d.shared_worker=1
    AND ${currentBrowseDispatchSql} AND ${browseReleaseSql})`;
