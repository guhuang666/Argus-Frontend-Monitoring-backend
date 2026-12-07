# 第一阶段实验总控：不限优先级（现状）下，20 万积压消费对上报延迟的影响。
#
# 三阶段：
#   1. 对照组：worker 停止，跑 180s，证明"无 worker 时延迟稳定"
#   2. 灌流量：100 项目 × 2000 = 20 万
#   3. 核心实验：起 worker，三路采集盯 540s
#
# 三路采集：
#   ctrl2-host / run2-host  宿主机 CPU% + 磁盘队列（不经过 docker，最可靠）
#   ctrl2-sched / run2-sched 三个容器 /proc/1/schedstat（等待 CPU 的累计时间）
#   ctrl2-watch / run2-watch 上报延迟逐秒
#
# 用法：powershell -ExecutionPolicy Bypass -File scripts/run-stage1.ps1

$ErrorActionPreference = 'Continue'
Set-Location 'E:\Argus\backend'

function Stamp($m) {
  Write-Host ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m)
}

Remove-Item ctrl2-host.log, ctrl2-sched.log, ctrl2-watch.log,
              run2-host.log, run2-sched.log, run2-watch.log -ErrorAction SilentlyContinue

# ───────────────── 阶段 1：对照组 ─────────────────
Stamp '阶段1 / 对照组：worker 保持停止，180s'
docker exec argus-redis-1 sh -c "redis-cli --scan --pattern 'bull:*' | xargs -r redis-cli del" 2>&1 | Out-Null
Stamp '空闲队列已清'

$base = (docker exec argus-postgres-1 psql -U argus -d argus -t -c "SELECT count(*) FROM error_events;" 2>&1 | Out-String).Trim()
Stamp "events 基线 = $base"

$p1 = Start-Process powershell -ArgumentList '-ExecutionPolicy','Bypass','-File','scripts/probe-host.ps1','ctrl2-host.log','200' -NoNewWindow -PassThru
$p2 = Start-Process powershell -ArgumentList '-ExecutionPolicy','Bypass','-File','scripts/probe-schedstat.ps1','ctrl2-sched.log','200' -NoNewWindow -PassThru
$env:DURATION = '180'; $env:LOG_FILE = 'ctrl2-watch.log'
$p3 = Start-Process node -ArgumentList 'scripts/drill-watch-api.mjs' -NoNewWindow -PassThru

Stamp '对照三路采集已启动（watch 180s / probe 200s）'
Start-Sleep -Seconds 195
Stamp '对照组结束'

# ───────────────── 阶段 2：灌流量 ─────────────────
Stamp '阶段2 / 灌流量：100 项目 × 2000 = 20 万'
$env:PER_PROJECT = '2000'; $env:LIMIT_PROJECTS = '0'; $env:CONCURRENCY = '10'
$env:MODE = 'batch'; $env:BATCH = '50'; $env:GROUPS = '1'

$f0 = Get-Date
node scripts/drill-flood.mjs 2>&1 | Select-String -Pattern '总事件|吞吐|成功|失败|429|400' | Select-Object -First 6
Stamp ("灌流结束，耗时 {0:N1}s" -f ((Get-Date) - $f0).TotalSeconds)

$after = (docker exec argus-postgres-1 psql -U argus -d argus -t -c "SELECT count(*) FROM error_events WHERE processed_at IS NULL;" 2>&1 | Out-String).Trim()
Stamp "灌后未归并 = $after"

# ───────────────── 阶段 3：核心实验 ─────────────────
Stamp '阶段3 / 核心实验：启动三路采集，15s 后拉起 worker'
$p1 = Start-Process powershell -ArgumentList '-ExecutionPolicy','Bypass','-File','scripts/probe-host.ps1','run2-host.log','580' -NoNewWindow -PassThru
$p2 = Start-Process powershell -ArgumentList '-ExecutionPolicy','Bypass','-File','scripts/probe-schedstat.ps1','run2-sched.log','580' -NoNewWindow -PassThru
$env:DURATION = '540'; $env:LOG_FILE = 'run2-watch.log'
$p3 = Start-Process node -ArgumentList 'scripts/drill-watch-api.mjs' -NoNewWindow -PassThru

Start-Sleep -Seconds 15
$t0 = Get-Date
docker compose up -d worker 2>&1 | Out-Null
Stamp ("worker 已启动，T+000 = {0}" -f $t0.ToString('HH:mm:ss'))

Start-Sleep -Seconds 550
Stamp '核心窗口结束，停 worker'
docker compose stop worker 2>&1 | Out-Null

$final = (docker exec argus-postgres-1 psql -U argus -d argus -t -c "SELECT count(*) FROM error_events WHERE processed_at IS NULL;" 2>&1 | Out-String).Trim()
$groups = (docker exec argus-postgres-1 psql -U argus -d argus -t -c "SELECT count(*) FROM error_groups;" 2>&1 | Out-String).Trim()
Stamp "结束时未归并 = $final    error_groups = $groups"
Stamp '全部完成'
