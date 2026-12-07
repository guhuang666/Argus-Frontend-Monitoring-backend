# 宿主机 CPU / 磁盘队列采集 —— 不经过 docker daemon。
#
# 为什么单独一个脚本：上一轮演练里 drill-pg-probe.mjs 用 `docker exec` 采数据，
# 结果 docker exec 自己超时，导致最关键的 10 秒完全没有 PG 数据。
# 这个脚本只用 Windows 性能计数器，docker 卡死也不影响它。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts/probe-host.ps1 host-probe.log 900

param(
  [string]$out = 'host-probe.log',
  [int]$seconds = 900
)

$ErrorActionPreference = 'SilentlyContinue'

$path = Join-Path (Get-Location) $out
$enc = [System.Text.UTF8Encoding]::new($false)
$sw = [System.IO.StreamWriter]::new($path, $false, $enc)
$sw.WriteLine('ts,cpu_total_pct,disk_queue')
$sw.Flush()

$deadline = (Get-Date).AddSeconds($seconds)

while ((Get-Date) -lt $deadline) {
  $ts = Get-Date -Format 'HH:mm:ss.fff'
  $cpu = (Get-Counter '\Processor(_Total)\% Processor Time').CounterSamples[0].CookedValue
  $dq = (Get-Counter '\PhysicalDisk(_Total)\Current Disk Queue Length').CounterSamples[0].CookedValue
  $sw.WriteLine(('{0},{1:F1},{2:F2}' -f $ts, $cpu, $dq))
  $sw.Flush()
  Start-Sleep -Milliseconds 1000
}

$sw.Close()
Write-Host "host-probe 完成: $path"
