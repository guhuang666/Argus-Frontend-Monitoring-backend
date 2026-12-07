# 只跑 A 组（本地 worker + 全局并发上限 16），不清库。
#
# 背景：在 run-ab-dirty.ps1 里 A 组的 worker 启动后一行日志都没写、进程也不在，
# 而手动用 Start-Process 跑同样的命令是正常的。怀疑是 Start-Process 没继承正确的工作目录。
# 这里显式加 -WorkingDirectory，并把启动结果打出来（PID / 是否存活），方便定位。
#
# 当前库状态：表内约 60 万行、未归并 20 万（B 组灌的还没消费）。

$ErrorActionPreference = 'Continue'
Set-Location 'E:\Argus\backend'
$root = (Get-Location).Path

function Stamp($m) {
  Write-Host ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m)
}

function Get-Backlog {
  (docker exec argus-postgres-1 psql -U argus -d argus -t -c "SELECT count(*) FROM error_events WHERE processed_at IS NULL;" | Out-String).Trim()
}

function Get-Dq {
  try { (Get-Counter '\PhysicalDisk(_Total)\Current Disk Queue Length').CounterSamples[0].CookedValue } catch { $null }
}

function Get-Cpu {
  try { (Get-Counter '\Processor(_Total)\% Processor Time').CounterSamples[0].CookedValue } catch { $null }
}

# 清掉残留（容器 worker 必须先停，否则它会抢 job）
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
  if ($_.CommandLine -and $_.CommandLine -notmatch 'Cursor\\cursor') { taskkill /F /T /PID $_.ProcessId 2>&1 | Out-Null }
}
docker compose stop worker 2>&1 | Out-Null
Start-Sleep -Seconds 3

Stamp ("起步：未归并 {0}" -f (Get-Backlog))

$prefix = 'dk2-A'
foreach ($f in @("$prefix-host.log", "$prefix-watch.log", "$prefix-worker.log", "$prefix-worker.err.log")) {
  Remove-Item $f -Force -ErrorAction SilentlyContinue
}

$env:DATABASE_URL = 'postgresql://argus:argus@127.0.0.1:5432/argus?schema=public'
$env:REDIS_HOST = '127.0.0.1'
$env:JWT_SECRET = 'local-verify-only'
$env:LOG_LEVEL = 'info'
$env:WORKER_GLOBAL_CONCURRENCY = '16'

# 启动 worker：显式指定工作目录
$wp = Start-Process node `
  -ArgumentList 'dist/src/worker.js' `
  -WorkingDirectory $root `
  -WindowStyle Hidden `
  -PassThru `
  -RedirectStandardOutput (Join-Path $root "$prefix-worker.log") `
  -RedirectStandardError (Join-Path $root "$prefix-worker.err.log")

Stamp ("worker 已发起，PID = {0}" -f $wp.Id)

# 等就绪（最多 180 秒），同时报告进程是否还活着
$deadline = (Get-Date).AddSeconds(180)
$ready = $false
while ((Get-Date) -lt $deadline) {
  if ($wp.HasExited) {
    Stamp ("⚠ worker 进程已退出，ExitCode = {0}" -f $wp.ExitCode)
    break
  }
  if ((Test-Path "$prefix-worker.log") -and
      (Select-String -Path "$prefix-worker.log" -Pattern '全局消费并发上限' -Quiet -ErrorAction SilentlyContinue)) {
    $ready = $true; break
  }
  Start-Sleep -Milliseconds 400
}
$t0 = Get-Date
Stamp ("worker 就绪 = {0}，T+000 = {1}" -f $ready, $t0.ToString('HH:mm:ss.fff'))

# 延迟采集
$env:DURATION = '400'; $env:LOG_FILE = "$prefix-watch.log"
$null = Start-Process node -ArgumentList 'scripts/drill-watch-api.mjs' -WorkingDirectory $root -WindowStyle Hidden -PassThru

# 内联采样
$enc = [System.Text.UTF8Encoding]::new($false)
$csv = [System.IO.StreamWriter]::new((Join-Path $root "$prefix-host.log"), $false, $enc)
$csv.WriteLine('ts,cpu_total_pct,disk_queue,backlog')
$csv.Flush()

$done = $false
$stopAt = (Get-Date).AddSeconds(900)
while ((Get-Date) -lt $stopAt) {
  $d = Get-Dq
  $c = Get-Cpu
  $b = Get-Backlog
  $cStr = ''
  if ($null -ne $c) { $cStr = '{0:F1}' -f $c }
  $dStr = ''
  if ($null -ne $d) { $dStr = '{0:F2}' -f $d }
  $csv.WriteLine(('{0},{1},{2},{3}' -f (Get-Date -Format 'HH:mm:ss.fff'), $cStr, $dStr, $b))
  $csv.Flush()
  if ($b -eq '0') { $done = $true; break }
}
$csv.Close()
$elapsed = ((Get-Date) - $t0).TotalSeconds
Stamp ("积压清零 = {0}，耗时 {1:N0}s，吞吐约 {2:N0} events/s" -f $done, $elapsed, (200000 / [Math]::Max(1, $elapsed)))

taskkill /F /T /PID $wp.Id 2>&1 | Out-Null
Start-Sleep -Seconds 2
Stamp 'A 组完成'
