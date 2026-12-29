param([int]$RootId, [int]$Seconds)
$ErrorActionPreference = 'Stop'
# Only children of our own test app are considered. Never retain command lines.
$watch = [Diagnostics.Stopwatch]::StartNew()
$workers = @{}
$last = -5
while ($watch.Elapsed.TotalSeconds -lt $Seconds) {
    if ($watch.Elapsed.TotalSeconds -gt $last+3) {
        $last = $watch.Elapsed.TotalSeconds
        $workers = @{ $RootId='host' }
        $current = Get-CimInstance Win32_Process -Filter "ParentProcessId=$RootId"
        foreach ($proc in $current) {
            if ($proc.Name -eq 'mediamtx.exe') { $workers[[int]$proc.ProcessId]='server' }
            if ($proc.Name -eq 'ffmpeg.exe') {
                $kind=if ($proc.CommandLine -match '-progress'){'publisher'}else{'monitor'}
                $workers[[int]$proc.ProcessId]=$kind
            }
            if ($proc.Name -eq 'msedgewebview2.exe') {
                $webId=[int]$proc.ProcessId
                $workers[$webId]='webview'
                foreach($browserChild in (Get-CimInstance Win32_Process -Filter "ParentProcessId=$webId")){
                    $workers[[int]$browserChild.ProcessId]='webview'
                }
            }
        }
    }
    $p=Get-Process -Id ([int[]]$workers.Keys) -ErrorAction SilentlyContinue
    if(!($p.Id -contains $RootId)){break}
    $t=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $values=@(foreach($s in $p){
        [PSCustomObject]@{
            id=$s.Id
            role=$workers[[int]$s.Id]
            time=$t
            cpu=$s.TotalProcessorTime.TotalMilliseconds
            rss=$s.WorkingSet64
        }
    })
    [PSCustomObject]@{t=$t;cores=[Environment]::ProcessorCount;p=$values}|ConvertTo-Json -Compress -Depth 4
    Start-Sleep -Milliseconds 900
}
