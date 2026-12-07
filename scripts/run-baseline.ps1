# 对照实验：干净库 + **无**并发上限（200 并发）。
#
# 这是分离"并发"和"库状态"两个变量的最后一块拼图：
#   已测：脏库 + 200 并发 → dq=88、max 5968ms      （第一阶段 run3）
#   已测：脏库 + 16 并发  → dq=1、 max 1388ms      （第一阶段 run4）
#   已测：干净库 + 16/64  → dq=1、 max 120/116ms   （第二阶段）
#   缺测：干净库 + 200 并发 ← 本脚本
#
# 判据：
#   如果 dq 和延迟跟 16 并发一样好 → 并发上限没用，只需清库
#   如果明显变差                → 并发上限确实有必要，必须保留
#
# WORKER_GLOBAL_CONCURRENCY 设成 10000：Semaphore 上限远大于实际项目数（101×2=202），
# 等价于"不限制"，行为与加这个功能之前完全一致。
#
# 用法：powershell -ExecutionPolicy Bypass -File scripts/run-baseline.ps1

$ErrorActionPreference = 'Continue'
Set-Location 'E:\Argus\backend'

$prefix = 's200'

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

# 清掉残留 node（保留 Cursor）
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
  if ($_.CommandLine -and $_.CommandLine -notmatch 'Cursor\\cursor') {
    taskkill /F /T /PID $_.ProcessId 2>&1 | Out-Null
  }
}
Start-Sleep -Seconds 2

# 干净库
Stamp '重置：清空所有实验表 + Redis 队列'
docker exec argus-postgres-1 psql -U argus -d argus -c "TRUNCATE error_events, error_groups, issue_stats_hourly, sessions, affected_users, performance_metrics CASCADE;" 2>&1 | Out-Null
docker exec argus-redis-1 sh -c "redis-cli --scan --pattern 'bull:*' | xargs -r redis-cli del" 2>&1 | Out-Null
Start-Sleep -Seconds 2
Stamp ("重置后未归并 = {0}" -f (Get-Backlog))

foreach ($f in @("$prefix-host.log", "$prefix-watch.log", "$prefix-worker.log", "$prefix-worker.err.log")) {
  for ($i = 0; $i -lt 12; $i++) {
    Remove-Item $f -Force -ErrorAction SilentlyContinue
    if (-not (Test-Path $f)) { break }
    Start-Sleep -Milliseconds 300
  }
}

$env:DATABASE_URL = 'postgresql://argus:argus@127.0.0.1:5432/argus?schema=public'
$env:REDIS_HOST = '127.0.0.1'
$env:JWT_SECRET = 'local-verify-only'
$env:LOG_LEVEL = 'info'
$env:WORKER_GLOBAL_CONCURRENCY = '10000'

# 灌 20 万
$env:PER_PROJECT = '2000'; $env:LIMIT_PROJECTS = '0'; $env:CONCURRENCY = '10'
$env:MODE = 'batch'; $env:BATCH = '50'; $env:GROUPS = '1'
$f0 = Get-Date
node scripts/drill-flood.mjs 2>&1 | Select-Object -Last 6
Stamp ("灌流完成，耗时 {0:N1}s" -f ((Get-Date) - $f0).TotalSeconds)
Stamp ("灌后未归并 = {0}" -f (Get-Backlog))

# 等 IO 平息
Stamp '等待灌流余波平息（dq<=2 连续 15 次）...'
$calm = 0
$ioDeadline = (Get-Date).AddSeconds(240)
while ((Get-Date) -lt $ioDeadline -and $calm -lt 15) {
  $d = Get-Dq
  if ($null -ne $d -and $d -le 2) { $calm += 1 } else { $calm = 0 }
  Start-Sleep -Milliseconds 500
}
Stamp ("IO 平息 = {0}" -f ($calm -ge 15))

# 起 worker（无上限）
$wp = Start-Process node -ArgumentList 'dist/src/worker.js' -NoNewWindow -PassThru `
  -RedirectStandardOutput "$prefix-worker.log" -RedirectStandardError "$prefix-worker.err.log"

$deadline = (Get-Date).AddSeconds(300)
$ready = $false
while ((Get-Date) -lt $deadline) {
  if ((Test-Path "$prefix-worker.log") -and
      (Select-String -Path "$prefix-worker.log" -Pattern '全局消费并发上限' -Quiet -ErrorAction SilentlyContinue)) {
    $ready = $true; break
  }
  Start-Sleep -Milliseconds 300
}
$t0 = Get-Date
Stamp ("worker 就绪 = {0}，T+000 = {1}" -f $ready, $t0.ToString('HH:mm:ss.fff'))

# 延迟采集
$env:DURATION = '360'; $env:LOG_FILE = "$prefix-watch.log"
$null = Start-Process node -ArgumentList 'scripts/drill-watch-api.mjs' -NoNewWindow -PassThru

# 内联采样
$logPath = Join-Path (Get-Location) "$prefix-host.log"
$enc = [System.Text.UTF8Encoding]::new($false)
$csv = [System.IO.StreamWriter]::new($logPath, $false, $enc)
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
Stamp ("积压清零 = {0}，耗时 {1:N0}s" -f $done, ((Get-Date) - $t0).TotalSeconds)

taskkill /F /T /PID $wp.Id 2>&1 | Out-Null
Start-Sleep -Seconds 3
Write-Host ''
Write-Host '=== s200-host.log ==='
Get-Content "$prefix-host.log" -Encoding utf8
Stamp '基线对照完成'
