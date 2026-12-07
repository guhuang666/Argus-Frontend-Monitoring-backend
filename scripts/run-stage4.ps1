# 对照实验：全局并发上限 16（本地 worker 进程，不用重建镜像）。
#
# 与 run-stage3.ps1 的唯一差别：
#   · 那次是容器里的 worker（无限制，200 并发）
#   · 这次是本地 node 进程 + WORKER_GLOBAL_CONCURRENCY=16
# 其余全部相同：同样的 20 万积压、同样的三路采集、同样的 540 秒窗口。
#
# 对比指标：磁盘队列峰值（上次 88）、api p99（上次 4629ms）、消费耗时。

$ErrorActionPreference = 'Continue'
Set-Location 'E:\Argus\backend'

function Stamp($m) {
  Write-Host ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m)
}

Remove-Item run4-host.log, run4-sched.log, run4-watch.log,
              worker4.log, worker4.err.log -ErrorAction SilentlyContinue

$before = (docker exec argus-postgres-1 psql -U argus -d argus -t -c "SELECT count(*) FROM error_events WHERE processed_at IS NULL;" | Out-String).Trim()
Stamp "backlog before = $before"

Stamp 'start three probes'
$null = Start-Process powershell -ArgumentList '-ExecutionPolicy','Bypass','-File','scripts/probe-host.ps1','run4-host.log','580' -NoNewWindow -PassThru
$null = Start-Process powershell -ArgumentList '-ExecutionPolicy','Bypass','-File','scripts/probe-schedstat.ps1','run4-sched.log','580' -NoNewWindow -PassThru
$env:DURATION = '540'; $env:LOG_FILE = 'run4-watch.log'
$null = Start-Process node -ArgumentList 'scripts/drill-watch-api.mjs' -NoNewWindow -PassThru

Start-Sleep -Seconds 15

# 本地 worker：连同一套 PG / Redis，只是并发被全局名额压到 16
$env:DATABASE_URL = 'postgresql://argus:argus@127.0.0.1:5432/argus?schema=public'
$env:REDIS_HOST = '127.0.0.1'
$env:JWT_SECRET = 'local-verify-only'
$env:LOG_LEVEL = 'info'
$env:WORKER_GLOBAL_CONCURRENCY = '16'

$t0 = Get-Date
$wp = Start-Process node -ArgumentList 'dist/src/worker.js' -NoNewWindow -PassThru `
  -RedirectStandardOutput 'worker4.log' -RedirectStandardError 'worker4.err.log'
Stamp ("local worker started (PID {0}), T+000 = {1}" -f $wp.Id, $t0.ToString('HH:mm:ss'))

Start-Sleep -Seconds 550
Stamp 'window end, stopping local worker'
Stop-Process -Id $wp.Id -Force -ErrorAction SilentlyContinue

$after = (docker exec argus-postgres-1 psql -U argus -d argus -t -c "SELECT count(*) FROM error_events WHERE processed_at IS NULL;" | Out-String).Trim()
Stamp "backlog after = $after"
Stamp 'done'
