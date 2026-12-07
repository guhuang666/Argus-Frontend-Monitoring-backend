# 核心实验（阶段 3 重跑）：20 万真实积压下的三路采集。
#
# 与 run-stage1.ps1 的区别：
#   1. 不再内部灌流量 —— 积压已经在库里（手工灌好的 20 万）
#   2. 不吞掉子进程输出：上一版用 `Select-Object -First 6` 过滤灌流输出，
#      会因为 PowerShell 提前关闭管道而把 node 进程杀掉，导致只灌了 19 个项目。
#
# 三路采集：
#   run3-host.log   宿主机 CPU% + 磁盘队列（不经过 docker，最可靠）
#   run3-sched.log  api/worker/pg 的 /proc/1/schedstat（等待 CPU 的累计时间）
#   run3-watch.log  上报延迟逐秒

$ErrorActionPreference = 'Continue'
Set-Location 'E:\Argus\backend'

function Stamp($m) {
  Write-Host ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m)
}

Remove-Item run3-host.log, run3-sched.log, run3-watch.log -ErrorAction SilentlyContinue

$before = (docker exec argus-postgres-1 psql -U argus -d argus -t -c "SELECT count(*) FROM error_events WHERE processed_at IS NULL;" | Out-String).Trim()
Stamp "backlog before = $before"

Stamp 'start three probes'
$null = Start-Process powershell -ArgumentList '-ExecutionPolicy','Bypass','-File','scripts/probe-host.ps1','run3-host.log','580' -NoNewWindow -PassThru
$null = Start-Process powershell -ArgumentList '-ExecutionPolicy','Bypass','-File','scripts/probe-schedstat.ps1','run3-sched.log','580' -NoNewWindow -PassThru
$env:DURATION = '540'; $env:LOG_FILE = 'run3-watch.log'
$null = Start-Process node -ArgumentList 'scripts/drill-watch-api.mjs' -NoNewWindow -PassThru

Start-Sleep -Seconds 15
$t0 = Get-Date
docker compose up -d worker 2>&1 | Out-Null
Stamp ("worker started, T+000 = {0}" -f $t0.ToString('HH:mm:ss'))

Start-Sleep -Seconds 550
Stamp 'window end, stopping worker'
docker compose stop worker 2>&1 | Out-Null

$after = (docker exec argus-postgres-1 psql -U argus -d argus -t -c "SELECT count(*) FROM error_events WHERE processed_at IS NULL;" | Out-String).Trim()
$groups = (docker exec argus-postgres-1 psql -U argus -d argus -t -c "SELECT count(*) FROM error_groups;" | Out-String).Trim()
Stamp "backlog after = $after   groups = $groups"
Stamp 'done'
