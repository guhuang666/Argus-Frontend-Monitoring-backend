# 并发上限扫描：16 / 32 / 64 各跑一轮 20 万积压，组间唯一变量是并发数。
#
# ── 为可比性：每组开始前清空数据库 ──────────────────────────────────────
#
# 实测发现起点数据量对写入速度影响极大：
#   空库   16 并发 → 48 秒消费完 20 万（约 4167 events/s），磁盘队列 0~2
#   69 万行库 16 并发 → 605 秒都没消费完（约 330 events/s）
# 所以三组必须都从 0 行开始，否则"16/32/64"之间比的不是并发，而是库的大小。
#
# ── 为可靠性：采集不启动子进程 ──────────────────────────────────────────
# 之前用 Start-Process 启动 probe-host.ps1 在循环里稳定产出 0 字节文件
# （单独手动跑又正常，原因未查明）。改成在主循环里内联采样，
# 反正本来就要每秒轮询积压，顺手记一条 CSV。
#
# ── 其余纪律（都是踩坑换来的）──────────────────────────────────────────
# 1. 不做 warm up：预热进程曾杀不干净、在后台抢 job，让正式 worker 空转。
# 2. T+000 以 worker 日志出现「全局并发上限」为准，不用脚本发起时刻。
# 3. 灌流后等 checkpoint 余波平息（dq<=2 连续 15 次），否则测到的是叠加。
# 4. 每组开始前清掉残留 node 进程。
#
# 用法：powershell -ExecutionPolicy Bypass -File scripts/run-sweep.ps1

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

function Kill-StrayWorkers {
  $killed = 0
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.CommandLine -and $_.CommandLine -notmatch 'Cursor\\cursor') {
      taskkill /F /T /PID $_.ProcessId 2>&1 | Out-Null
      $killed += 1
    }
  }
  if ($killed -gt 0) { Start-Sleep -Seconds 2; Stamp "清理残留 node 进程 $killed 个" }
}

function Reset-Experiment {
  docker exec argus-postgres-1 psql -U argus -d argus -c "TRUNCATE error_events, error_groups, issue_stats_hourly, sessions, affected_users, performance_metrics CASCADE;" 2>&1 | Out-Null
  docker exec argus-redis-1 sh -c "redis-cli --scan --pattern 'bull:*' | xargs -r redis-cli del" 2>&1 | Out-Null
  Start-Sleep -Seconds 2
}

$env:DATABASE_URL = 'postgresql://argus:argus@127.0.0.1:5432/argus?schema=public'
$env:REDIS_HOST = '127.0.0.1'
$env:JWT_SECRET = 'local-verify-only'
$env:LOG_LEVEL = 'info'

foreach ($conc in @(16, 32, 64)) {
  $prefix = "s$conc"
  Stamp "══════ 并发上限 $conc 开始 ══════"

  Kill-StrayWorkers

  # 每组都从空库开始 —— 否则比的是库大小不是并发
  Stamp '重置：清空 error_events / error_groups / Redis 队列'
  Reset-Experiment
  Stamp ("重置后未归并 = {0}" -f (Get-Backlog))

  foreach ($f in @("$prefix-host.log", "$prefix-watch.log", "$prefix-worker.log", "$prefix-worker.err.log")) {
    for ($i = 0; $i -lt 12; $i++) {
      Remove-Item $f -Force -ErrorAction SilentlyContinue
      if (-not (Test-Path $f)) { break }
      Start-Sleep -Milliseconds 300
    }
  }

  # ── 灌 20 万 ──
  $env:WORKER_GLOBAL_CONCURRENCY = "$conc"
  $env:PER_PROJECT = '2000'; $env:LIMIT_PROJECTS = '0'; $env:CONCURRENCY = '10'
  $env:MODE = 'batch'; $env:BATCH = '50'; $env:GROUPS = '1'
  $f0 = Get-Date
  node scripts/drill-flood.mjs 2>&1 | Select-Object -Last 6
  Stamp ("灌流完成，耗时 {0:N1}s" -f ((Get-Date) - $f0).TotalSeconds)
  Stamp ("灌后未归并 = {0}" -f (Get-Backlog))

  # ── 等灌流余波平息 ──
  Stamp '等待灌流余波平息（dq<=2 连续 15 次）...'
  $calm = 0
  $ioDeadline = (Get-Date).AddSeconds(240)
  while ((Get-Date) -lt $ioDeadline -and $calm -lt 15) {
    $d = Get-Dq
    if ($null -ne $d -and $d -le 2) { $calm += 1 } else { $calm = 0 }
    Start-Sleep -Milliseconds 500
  }
  Stamp ("IO 平息 = {0}" -f ($calm -ge 15))

  # ── 启动 worker，等它就绪 ──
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

  # ── 延迟采集 ──
  $env:DURATION = '360'; $env:LOG_FILE = "$prefix-watch.log"
  $null = Start-Process node -ArgumentList 'scripts/drill-watch-api.mjs' -NoNewWindow -PassThru

  # ── 主循环内联采样 ──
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
  Stamp "══════ 并发上限 $conc 结束 ══════"
}

Kill-StrayWorkers
Stamp '全部完成'
