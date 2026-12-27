$ErrorActionPreference='Stop'
$client=Join-Path $PSScriptRoot 'apply-metadata-repair.ps1'
$plan=Join-Path $PSScriptRoot '../.runtime/repair-client-test.json'
$credential=New-Object System.Management.Automation.PSCredential('sample',(ConvertTo-SecureString 'sample-private-password' -AsPlainText -Force))
$rows=@(1,2 | ForEach-Object { [PSCustomObject]@{jobId=[Guid]::NewGuid().ToString();assetId=[Guid]::NewGuid().ToString();uploadId=[Guid]::NewGuid().ToString();mediaId="sample-$_";referenceCode="SAMPLE-00$_";expectedVersion=2;proposedPatch=@{referenceCode="SAMPLE-00$_";title='Source title'};provenance=@{};projectData=@{fixture=$true}} })
@{records=$rows} | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $plan -Encoding UTF8
$global:repairTestrequests=@();$global:repairTestmode='success';$global:repairTestapprovals=0
function global:Invoke-RestMethod {
  param($Uri,$Method,$Headers,$WebSession,$MaximumRedirection,$TimeoutSec,$ErrorAction,$ContentType,$Body)
  if (!$WebSession -or $Headers.Origin -ne 'https://flow.fixture.test' -or $MaximumRedirection -ne 0) { throw 'Unsafe request options.' }
  $path=([Uri]$Uri).AbsolutePath;$global:repairTestrequests+=@{path=$path;method=$Method}
  if ($path -eq '/api/login') { $login=$Body|ConvertFrom-Json; if ($login.username -ne 'sample' -or $login.password -ne 'sample-private-password') { throw 'Incorrect fixture login.' };return @{ok=$true} }
  if ($path -eq '/api/logout') { return @{ok=$true} }
  if ($path.EndsWith('/metadata/approve')) {
    $global:repairTestapprovals++;if ($global:repairTestmode -eq 'unknown-post') { throw 'Simulated connection loss.' }
    $bodyValue=$Body|ConvertFrom-Json;if ($bodyValue.expectedVersion -ne 2) { throw 'Missing atomic version fence.' };return @{ok=$true}
  }
  $row=$rows|Where-Object { $path -eq ('/api/jobs/'+$_.jobId) }|Select-Object -First 1
  if (!$row) { throw 'Unexpected fixture request.' }
  return @{job=@{asset_id=$row.assetId;upload_id=$row.uploadId;media_id=$(if ($global:repairTestmode -eq 'swapped' -and $row.jobId -eq $rows[1].jobId) {'substituted'}else{$row.mediaId});metadata_version=$(if ($global:repairTestmode -eq 'stale'){3}else{2});reference_code=$row.referenceCode}}
}
try {
  $review=@(& $client -Origin 'https://flow.fixture.test' -Plan $plan)
  if ($global:repairTestrequests.Count -ne 0 -or $review.Count -ne 2) { throw 'Offline review must not authenticate or write.' }
  $result=@(& $client -Origin 'https://flow.fixture.test' -Plan $plan -Apply -Credential $credential)
  if ($global:repairTestapprovals -ne 2 -or $result.Count -ne 2 -or $result[0].PanelSyncVerified) { throw 'Approval must not claim Panel synchronization.' }
  $paths=@($global:repairTestrequests.path)
  if ($paths[1] -ne ('/api/jobs/'+$rows[0].jobId) -or $paths[2] -ne ('/api/jobs/'+$rows[1].jobId)) { throw 'Every identity must be checked before any approval.' }
  foreach ($mode in @('swapped','stale','unknown-post')) {
    $global:repairTestmode=$mode;$global:repairTestapprovals=0;$global:repairTestrequests=@();$failed=$false
    try { $null=& $client -Origin 'https://flow.fixture.test' -Plan $plan -Apply -Credential $credential } catch { $failed=$true;if ($_.Exception.Message.Contains('sample-private-password')) { throw 'Secret in error.' } }
    $expected=if ($mode -eq 'unknown-post') {1}else{0}
    if (!$failed -or $global:repairTestapprovals -ne $expected -or $global:repairTestrequests[-1].path -ne '/api/logout') { throw "Failed safety case: $mode" }
  }
  Write-Output 'PASS: offline review, authenticated API options, all-record preflight, identity/version fences, no uncertain POST retry, logout and honest sync status.'
} finally { Remove-Variable repairTestrequests,repairTestmode,repairTestapprovals -Scope Global -ErrorAction SilentlyContinue; Remove-Item Function:/Invoke-RestMethod -ErrorAction SilentlyContinue;Remove-Item -LiteralPath $plan -ErrorAction SilentlyContinue }
