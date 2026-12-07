# A/B 对照（**不清库**）：让数据库保持大量历史数据的状态。
#
# 与 run-ab.ps1 的区别：
#   · 不 TRUNCATE —— 库里的历史数据全部保留
#   · 顺序改成 B → A，故意让 A（有上限）在**更大的库**上跑
#
# 为什么顺序反过来：
#   两组都往同一个库灌 20 万，库会越跑越大。
#   B 先跑 → 起点 20 万；A 后跑 → 起点 40 万。
#   如果 A 在**更差的条件下**（库更大）仍然比 B 好，那"并发上限有用"这个结论就更硬。
#
# 其余纪律同 run-ab.ps1：
#   · 只清 Redis 队列（不清表），否则上一轮的 job 会干扰
#   · 灌流后等 dq 平息再起 worker
#   · T+000 用 worker 就绪对齐
#   · 主循环内联采样
#
# 用法：powershell -ExecutionPolicy Bypass -File scripts/run-ab-dirty.ps1

$ErrorActionPreference = 'Continue'
Set-Location 'E:\Argus\backend'

function Stamp($m) {
  Write-Host ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m)
}

function Get-Backlog {
  (docker exec argus-postgres-1 psql -U argus -d argus -t -c "SELECT count(*) FROM error_events WHERE processed_at IS NULL;" | Out-String).Trim()
}

function Get-Total {
  (docker exec argus-postgres-1 psql -U argus -d argus -t -c "SELECT count(*) FROM error_events;" | Out-String).Trim()
}

function Get-Dq {
  try { (Get-Counter '\PhysicalDisk(_Total)\Current Disk Queue Length').CounterSamples[0].CookedValue } catch { $null }
}

function Get-Cpu {
  try { (Get-Counter '\Processor(_Total)\% Processor Time').CounterSamples[0].CookedValue } catch { $null }
}

function Wait-IoCalm([int]$maxSec) {
  $calm = 0
  $deadline = (Get-Date).AddSeconds($maxSec)
  while ((Get-Date) -lt $deadline) {
    $d = Get-Dq
    if ($null -ne $d -and $d -le 2) { $calm += 1 } else { $calm = 0 }
    if ($calm -ge 15) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

function Kill-StrayWorkers {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.CommandLine -and $_.CommandLine -notmatch 'Cursor\\cursor') {
      taskkill /F /T /PID $_.ProcessId 2>&1 | Out-Null
    }
  }
  docker compose stop worker 2>&1 | Out-Null
  Start-Sleep -Seconds 2
}

$env:DATABASE_URL = 'postgresql://argus:argus@127.0.0.1:5432/argus?schema=public'
$env:REDIS_HOST = '127.0.0.1'
$env:JWT_SECRET = 'local-verify-only'
$env:LOG_LEVEL = 'info'

# 先 B（无上限，起点小）再 A（有上限，起点大）——对 A 更不利，结论更强
foreach ($group in @('B', 'A')) {
  $prefix = "dk-$group"
  if ($group -eq 'A') {
    Stamp '══════ A 组：本地 worker，全局并发上限 16 ══════'
  } else {
    Stamp '══════ B 组：容器 worker（无并发上限）══════'
  }

  Kill-StrayWorkers
  # 只清队列，**不清表**
  docker exec argus-redis-1 sh -c "redis-cli --scan --pattern 'bull:*' | xargs -r redis-cli del" 2>&1 | Out-Null
  Start-Sleep -Seconds 2
  Stamp ("起步状态：表内 {0} 行，未归并 {1}" -f (Get-Total), (Get-Backlog))

  foreach ($f in @("$prefix-host.log", "$prefix-watch.log", "$prefix-worker.log")) {
    for ($i = 0; $i -lt 12; $i++) {
      Remove-Item $f -Force -ErrorAction SilentlyContinue
      if (-not (Test-Path $f)) { break }
      Start-Sleep -Milliseconds 300
    }
  }

  # 往已有数据上再灌 20 万
  $env:PER_PROJECT = '2000'; $env:LIMIT_PROJECTS = '0'; $env:CONCURRENCY = '10'
  $env:MODE = 'batch'; $env:BATCH = '50'; $env:GROUPS = '1'
  $f0 = Get-Date
  node scripts/drill-flood.mjs 2>&1 | Select-Object -Last 4
  Stamp ("灌流完成，耗时 {0:N1}s" -f ((Get-Date) - $f0).TotalSeconds)
  Stamp ("灌后：表内 {0} 行，未归并 {1}" -f (Get-Total), (Get-Backlog))

  Stamp '等待灌流余波平息（dq<=2 连续 15 次）...'
  $calmed = Wait-IoCalm 240
  Stamp ("IO 平息 = {0}" -f $calmed)

  # 起 worker
  $wp = $null
  if ($group -eq 'A') {
    $env:WORKER_GLOBAL_CONCURRENCY = '16'
    $wp = Start-Process node -ArgumentList 'dist/src/worker.js' -NoNewWindow -PassThru `
      -RedirectStandardOutput "$prefix-worker.log" -RedirectStandardError "$prefix-worker.err.log"
    $logFile = "$prefix-worker.log"
  } else {
    docker compose up -d worker 2>&1 | Out-Null
    $logFile = "$prefix-worker.log"
  }

  $deadline = (Get-Date).AddSeconds(300)
  $ready = $false
  while ((Get-Date) -lt $deadline) {
    if ($group -eq 'A') {
      if ((Test-Path $logFile) -and
          (Select-String -Path $logFile -Pattern '全局消费并发上限' -Quiet -ErrorAction SilentlyContinue)) {
        $ready = $true; break
      }
    } else {
      $logs = docker compose logs worker --tail 200 2>&1 | Out-String
      if ($logs -match '已启动消费队列') { $ready = $true; break }
    }
    Start-Sleep -Milliseconds 400
  }
  $t0 = Get-Date
  Stamp ("worker 就绪 = {0}，T+000 = {1}" -f $ready, $t0.ToString('HH:mm:ss.fff'))

  $env:DURATION = '360'; $env:LOG_FILE = "$prefix-watch.log"
  $null = Start-Process node -ArgumentList 'scripts/drill-watch-api.mjs' -NoNewWindow -PassThru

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
  $elapsed = ((Get-Date) - $t0).TotalSeconds
  Stamp ("积压清零 = {0}，耗时 {1:N0}s，吞吐约 {2:N0} events/s" -f $done, $elapsed, (200000 / [Math]::Max(1, $elapsed)))

  if ($group -eq 'A') {
    if ($null -ne $wp) { taskkill /F /T /PID $wp.Id 2>&1 | Out-Null }
  } else {
    docker compose stop worker 2>&1 | Out-Null
  }
  Start-Sleep -Seconds 3
  Stamp ("$group 组结束，表内 $(Get-Total) 行")
  Write-Host ''
}

Kill-StrayWorkers
Stamp '全部完成'
