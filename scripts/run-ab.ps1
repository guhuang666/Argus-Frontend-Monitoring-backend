# A/B 对照：本地 worker（有全局并发上限） vs 容器 worker（旧镜像，无上限）。
#
# 两组唯一的设计差异：
#   A 组：本地 node 跑 dist/src/worker.js，WORKER_GLOBAL_CONCURRENCY=16
#         → 总并发被压到 16
#   B 组：docker compose up -d worker，用 v1.1.0-backend 镜像（今天之前的代码）
#         → 没有全局上限，总并发 = 101 项目 × 2 = 202
#
# ⚠️ 必须知道的混淆变量：A 在宿主机跑、B 在 Docker VM 内跑，CPU/IO 竞争环境不同。
#    所以这不是"纯并发数"对比，而是"实际部署选择"对比：
#    「本地跑新代码」 vs 「容器跑旧镜像」。
#
# 为了保证可比，两组共同遵守：
#   1. 每组前 TRUNCATE 全部实验表 + 清 Redis 队列（否则比的是库大小）
#   2. 灌同样 20 万条
#   3. 等灌流余波平息（dq<=2 连续 15 次）再起 worker
#   4. T+000 用「worker 就绪」对齐，不用脚本发起时刻
#   5. 主循环内联采样 CPU / 磁盘队列 / 积压（不用子进程）
#
# 用法：powershell -ExecutionPolicy Bypass -File scripts/run-ab.ps1

$ErrorActionPreference = 'Continue'
Set-Location 'E:\Argus\backend'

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

foreach ($group in @('A', 'B')) {
  $prefix = "ab-$group"
  if ($group -eq 'A') {
    Stamp '══════ A 组：本地 worker，全局并发上限 16 ══════'
  } else {
    Stamp '══════ B 组：容器 worker（v1.1.0 镜像，无并发上限）══════'
  }

  Kill-StrayWorkers
  docker exec argus-postgres-1 psql -U argus -d argus -c "TRUNCATE error_events, error_groups, issue_stats_hourly, sessions, affected_users, performance_metrics CASCADE;" 2>&1 | Out-Null
  docker exec argus-redis-1 sh -c "redis-cli --scan --pattern 'bull:*' | xargs -r redis-cli del" 2>&1 | Out-Null
  Start-Sleep -Seconds 2
  Stamp ("重置后未归并 = {0}" -f (Get-Backlog))

  foreach ($f in @("$prefix-host.log", "$prefix-watch.log", "$prefix-worker.log")) {
    for ($i = 0; $i -lt 12; $i++) {
      Remove-Item $f -Force -ErrorAction SilentlyContinue
      if (-not (Test-Path $f)) { break }
      Start-Sleep -Milliseconds 300
    }
  }

  # 灌 20 万
  $env:PER_PROJECT = '2000'; $env:LIMIT_PROJECTS = '0'; $env:CONCURRENCY = '10'
  $env:MODE = 'batch'; $env:BATCH = '50'; $env:GROUPS = '1'
  $f0 = Get-Date
  node scripts/drill-flood.mjs 2>&1 | Select-Object -Last 4
  Stamp ("灌流完成，耗时 {0:N1}s" -f ((Get-Date) - $f0).TotalSeconds)
  Stamp ("灌后未归并 = {0}" -f (Get-Backlog))

  Stamp '等待灌流余波平息（dq<=2 连续 15 次）...'
  $calmed = Wait-IoCalm 240
  Stamp ("IO 平息 = {0}" -f $calmed)

  # 起 worker（按组区分）
  $wp = $null
  if ($group -eq 'A') {
    $env:WORKER_GLOBAL_CONCURRENCY = '16'
    $wp = Start-Process node -ArgumentList 'dist/src/worker.js' -NoNewWindow -PassThru `
      -RedirectStandardOutput "$prefix-worker.log" -RedirectStandardError "$prefix-worker.err.log"
    $logFile = "$prefix-worker.log"
  } else {
    # 容器 worker：用旧镜像，没有 WORKER_GLOBAL_CONCURRENCY 这个功能
    docker compose up -d worker 2>&1 | Out-Null
    $logFile = "$prefix-worker.log"
  }

  # 等 worker 就绪
  $deadline = (Get-Date).AddSeconds(300)
  $ready = $false
  while ((Get-Date) -lt $deadline) {
    if ($group -eq 'A') {
      if ((Test-Path $logFile) -and
          (Select-String -Path $logFile -Pattern '全局消费并发上限' -Quiet -ErrorAction SilentlyContinue)) {
        $ready = $true; break
      }
    } else {
      # 容器 worker：等它打印"已启动消费队列"（旧镜像没有全局上限那行）
      $logs = docker compose logs worker --tail 200 2>&1 | Out-String
      if ($logs -match '已启动消费队列') { $ready = $true; break }
    }
    Start-Sleep -Milliseconds 400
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
  $elapsed = ((Get-Date) - $t0).TotalSeconds
  Stamp ("积压清零 = {0}，耗时 {1:N0}s，吞吐约 {2:N0} events/s" -f $done, $elapsed, (200000 / [Math]::Max(1, $elapsed)))

  # 停 worker
  if ($group -eq 'A') {
    if ($null -ne $wp) { taskkill /F /T /PID $wp.Id 2>&1 | Out-Null }
  } else {
    docker compose stop worker 2>&1 | Out-Null
  }
  Start-Sleep -Seconds 3
  Stamp "══════ $group 组结束 ══════"
  Write-Host ''
}

Kill-StrayWorkers
Stamp '全部完成'
