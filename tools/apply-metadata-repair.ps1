param(
  [Parameter(Mandatory=$true)][Uri]$Origin,
  [Parameter(Mandatory=$true)][string]$Plan,
  [switch]$Apply,
  [System.Management.Automation.PSCredential]$Credential,
  [switch]$AllowLoopback
)
$ErrorActionPreference = 'Stop'
$loopback = $AllowLoopback -and $Origin.Scheme -eq 'http' -and $Origin.Host -in @('127.0.0.1','localhost')
if (($Origin.Scheme -ne 'https' -and !$loopback) -or $Origin.UserInfo -or $Origin.Query -or $Origin.Fragment -or $Origin.AbsolutePath -ne '/') { throw 'Use a root HTTPS Flow origin.' }
$base = $Origin.AbsoluteUri.TrimEnd('/')
$document = Get-Content -Raw -LiteralPath $Plan | ConvertFrom-Json
$rows = @($document.records)
if (!$rows.Count -or $rows.Count -gt 100) { throw 'The plan must contain 1 to 100 records.' }
$seen = @{}
foreach ($row in $rows) {
  if (!$row.jobId -or !$row.assetId -or !$row.uploadId -or !$row.mediaId -or !$row.referenceCode -or $null -eq $row.expectedVersion -or !$row.proposedPatch -or !$row.provenance -or !$row.projectData) { throw 'Incomplete exact-media repair plan.' }
  foreach ($field in @('jobId','assetId','uploadId')) { $parsed = [Guid]::Empty; if (![Guid]::TryParse([string]$row.$field,[ref]$parsed)) { throw 'Invalid repair identity.' } }
  if ($seen.ContainsKey([string]$row.jobId)) { throw 'Duplicate job in repair plan.' }; $seen[[string]$row.jobId] = $true
  if ([long]$row.expectedVersion -lt 0 -or [decimal]$row.expectedVersion -ne [long]$row.expectedVersion) { throw 'Invalid metadata version.' }
  if (([string]$row.proposedPatch.referenceCode).ToUpperInvariant() -ne ([string]$row.referenceCode).ToUpperInvariant()) { throw 'Patch reference does not match the repair record.' }
  if ($row.proposedPatch.PSObject.Properties.Name -contains 'categories') { throw 'Automatic category synchronization is not allowed.' }
  if (($row | ConvertTo-Json -Depth 100 -Compress).Length -gt 900000) { throw 'Repair record exceeds the request budget.' }
}
if (!$Apply) {
  $rows | ForEach-Object { [PSCustomObject]@{Reference=$_.referenceCode;ExpectedVersion=$_.expectedVersion;Fields=($_.proposedPatch.PSObject.Properties.Name -join ', ');Applied=$false} }
  return
}
if (!$Credential) { $Credential = Get-Credential -Message 'Enter your Flow operator login. It stays on this computer.' }
if (!$Credential) { throw 'Flow login is required.' }
$session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
function Request-Flow([string]$Path,[string]$Method='GET',$Body=$null) {
  $options = @{Uri=($base+'/api'+$Path);Method=$Method;Headers=@{Origin=$base};WebSession=$session;MaximumRedirection=0;TimeoutSec=25;ErrorAction='Stop'}
  if ($null -ne $Body) { $options.ContentType='application/json'; $options.Body=($Body | ConvertTo-Json -Depth 100 -Compress) }
  try { Invoke-RestMethod @options }
  catch { throw "Flow request failed at $Path. No write was retried; check Trace before retrying an uncertain approval." }
}
$signedIn=$false
try {
  $login=@{username=$Credential.UserName;password=$Credential.GetNetworkCredential().Password}
  try { $response=Request-Flow '/login' 'POST' $login; if (!$response.ok) { throw 'Login rejected.' }; $signedIn=$true }
  finally { $login.Clear(); Remove-Variable login -ErrorAction SilentlyContinue }
  # Check every record before the first approval. The server repeats the
  # version check atomically; no session or authorization is created in SQL.
  foreach ($row in $rows) {
    $trace=Request-Flow ('/jobs/'+$row.jobId)
    if ($trace.archived -or !$trace.job) { throw 'A planned media record was removed.' }
    foreach ($pair in @(@('assetId','asset_id'),@('uploadId','upload_id'),@('mediaId','media_id'))) {
      if ([string]$row.($pair[0]) -cne [string]$trace.job.($pair[1])) { throw 'Exact media identity changed; no approvals submitted.' }
    }
    if ([long]$trace.job.metadata_version -ne [long]$row.expectedVersion -or ([string]$trace.job.reference_code).ToUpperInvariant() -ne ([string]$row.referenceCode).ToUpperInvariant()) { throw 'Metadata changed; regenerate and review the plan.' }
  }
  foreach ($row in $rows) {
    $approved=Request-Flow ('/jobs/'+$row.jobId+'/metadata/approve') 'POST' @{expectedVersion=[long]$row.expectedVersion;patch=$row.proposedPatch;provenance=$row.provenance;projectData=$row.projectData}
    if (!$approved.ok) { throw 'Flow did not acknowledge metadata approval. Check Trace before retrying.' }
    [PSCustomObject]@{Reference=$row.referenceCode;Approved=$true;PanelSyncVerified=$false;Note='Approval saved; verify Panel receipt separately.'}
  }
}
finally {
  if ($signedIn) { try { $null=Request-Flow '/logout' 'POST' @{} } catch { Write-Warning 'Repair session logout could not be confirmed. It was not saved to disk.' } }
  $Credential=$null; $session=$null
}
