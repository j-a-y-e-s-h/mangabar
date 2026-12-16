param([int]$TargetPid,[string]$Evidence)
$ErrorActionPreference='Stop'
$phase=Join-Path $Evidence 'phase.txt'
$javaFile=Join-Path $Evidence 'java-pid.txt'
$done=Join-Path $Evidence 'done'
$out=Join-Path $Evidence 'samples.jsonl'
[System.IO.File]::WriteAllText((Join-Path $Evidence 'sampler-ready'),'1')
while (!(Test-Path $done)) {
  $hostProcess=Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
  if (!$hostProcess) { break }
  $java=$null
  if (Test-Path $javaFile) {
    try { $java=Get-Process -Id ([int](Get-Content $javaFile -Raw)) -ErrorAction SilentlyContinue } catch {}
  }
  $p='unknown'
  try { $p=([string](Get-Content $phase -Raw)).Trim() } catch {}
  $row=@{time=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();phase=$p;hostRss=[long]$hostProcess.WorkingSet64;hostPrivate=[long]$hostProcess.PrivateMemorySize64;hostCpu=[double]$hostProcess.CPU;javaRss=0;javaPrivate=0;javaCpu=0}
  if ($java) {try {$java.Refresh();$row.javaRss=[long]$java.WorkingSet64;$row.javaPrivate=[long]$java.PrivateMemorySize64;$row.javaCpu=[double]$java.TotalProcessorTime.TotalSeconds} catch {}}
  Add-Content -LiteralPath $out -Value ($row | ConvertTo-Json -Compress) -Encoding UTF8
  Start-Sleep -Milliseconds 250
}
