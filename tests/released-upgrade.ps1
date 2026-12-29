param(
    [Parameter(Mandatory)]
    [ValidateSet('installer', 'portable')]
    [string]$Channel
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:STREAMDESK_HOST_KIND -ne 'github-hosted' -or
    $env:GITHUB_REPOSITORY -ne 'whoarei/streaming-tools') {
    throw 'Only run in a disposable GitHub-hosted runner for this project'
}

$from = $env:STREAMDESK_FROM_VERSION
$to = (Get-Content -LiteralPath package.json -Raw | ConvertFrom-Json).version
if ($from -notmatch '^\d+\.\d+\.\d+$' -or $to -notmatch '^\d+\.\d+\.\d+$' -or [version]$from -ge [version]$to) {
    throw 'Invalid upgrade pair'
}
$portable = $Channel -eq 'portable'
$suffix = if ($portable) { '.zip' } else { '-setup.exe' }
$previous = (Resolve-Path "artifacts/v$from/StreamDesk-$from-win-x64$suffix").Path
$current = (Resolve-Path "artifacts/v$to/StreamDesk-$to-win-x64$suffix").Path
$extractor = Join-Path $env:ProgramFiles '7-Zip\7z.exe'
$env:STREAMDESK_REPORT = Join-Path $PWD "artifacts/upgrade-$Channel"
$reference = Join-Path $env:RUNNER_TEMP "verified-$Channel"
if ($portable) {
    $versions = Join-Path $env:RUNNER_TEMP 'portable'
    & $extractor x -y -bso0 -bsp0 $previous "-o$versions"
    if ($LASTEXITCODE) { throw 'Could not extract previous ZIP' }
    $oldExe = Join-Path $versions "StreamDesk-$from-win-x64\StreamDesk.exe"
    $newExe = Join-Path $versions "StreamDesk-$to-win-x64\StreamDesk.exe"
    if (Test-Path -LiteralPath $newExe) { throw 'Target must not already exist' }
} else {
    $oldExe = $newExe = Join-Path $env:LOCALAPPDATA 'StreamDesk\streamdesk.exe'
    if (Test-Path -LiteralPath $oldExe) { throw 'Expected a clean runner' }
    $setup = Start-Process -FilePath $previous -ArgumentList '/S','/NS' -WindowStyle Hidden -PassThru -Wait
    if ($setup.ExitCode) { throw "NSIS exited with $($setup.ExitCode)" }
}
if ((Get-Item -LiteralPath $oldExe).VersionInfo.ProductVersion -ne $from) { throw 'Unexpected original version' }
$before = (Get-FileHash -LiteralPath $oldExe).Hash
$env:STREAMDESK_EXE = $oldExe
node tests/installed-upgrade.mjs $Channel
if ($LASTEXITCODE) { throw 'The in-app update failed' }

$until = [datetime]::UtcNow.AddMinutes(3)
do {
    Start-Sleep -Seconds 2
    $new = Get-Process -Name streamdesk -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $newExe -and $_.MainWindowHandle -ne 0 }
    $version = (Get-Item -LiteralPath $newExe -ErrorAction SilentlyContinue).VersionInfo.ProductVersion
} until (($new -and $version -eq $to) -or [datetime]::UtcNow -gt $until)
if (!$new -or $version -ne $to) {
    Get-Process -Name '*StreamDesk*' -ErrorAction SilentlyContinue | Select-Object Name,Path,MainWindowTitle
    throw "No automatic relaunch of $to within 3 minutes. Found version $version"
}
if ($portable) {
    if ((Get-FileHash -LiteralPath $oldExe).Hash -ne $before) { throw 'The original portable copy was modified' }
} else {
    $reg = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\StreamDesk'
    if ($reg.DisplayVersion -ne $to) { throw 'Uninstall registration has the wrong version' }
}
& $extractor x -y -bso0 -bsp0 $current "-o$reference"
if ($LASTEXITCODE) { throw 'Could not extract verified reference' }
if ($portable) { $reference = Join-Path $reference "StreamDesk-$to-win-x64" }
$installed = Split-Path -Parent $newExe
$files = @((Get-Item -LiteralPath (Join-Path $reference 'streamdesk.exe'))) +
    @(Get-ChildItem -LiteralPath (Join-Path $reference 'resources') -File -Recurse)
foreach ($file in $files) {
    $relative = [IO.Path]::GetRelativePath($reference, $file.FullName)
    if ((Get-FileHash -LiteralPath (Join-Path $installed $relative)).Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash) {
        throw "Unexpected content $relative"
    }
}
Write-Host "Verified $Channel in-app upgrade and restart from $from to $to with $($files.Count) matching files"
foreach ($p in $new) {
    if (!$p.CloseMainWindow()) { throw 'Unable to close restarted app' }
    if (!$p.WaitForExit(20000)) { throw 'Restarted app did not exit' }
}
$env:STREAMDESK_EXE = $newExe
node tests/smoke.mjs
if ($LASTEXITCODE) { throw 'Updated app did not play all protocols' }
