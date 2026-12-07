# 进程级 CPU 等待时间采集（/proc/1/schedstat）。
#
# 这是回答"到底是不是抢不到 CPU"最直接的指标：
#   schedstat 三个字段 = 累计运行(ns) | 累计在 runqueue 等待(ns) | 时间片数
#
# 第二个字段才是证据 —— 进程明明 ready 了，却排不上 CPU。
# CPU% 只能告诉你"跑了多久"，schedstat 告诉你"想跑但没排上"。
#
# ⚠️ 这个脚本依赖 docker exec，所以它自己也可能被拖垮（上一轮就是这样）。
#    日志里出现长时间空档，本身就是"整机调度异常"的证据之一。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts/probe-schedstat.ps1 sched-probe.log 900

param(
  [string]$out = 'sched-probe.log',
  [int]$seconds = 900
)

$ErrorActionPreference = 'SilentlyContinue'

$path = Join-Path (Get-Location) $out
$enc = [System.Text.UTF8Encoding]::new($false)
$sw = [System.IO.StreamWriter]::new($path, $false, $enc)
$sw.WriteLine('ts,api_run_ns,api_wait_ns,api_slices,worker_run_ns,worker_wait_ns,worker_slices,pg_run_ns,pg_wait_ns,pg_slices')
$sw.Flush()

$deadline = (Get-Date).AddSeconds($seconds)

while ((Get-Date) -lt $deadline) {
  $ts = Get-Date -Format 'HH:mm:ss.fff'
  $cells = @()

  foreach ($c in @('argus-api-1', 'argus-worker-1', 'argus-postgres-1')) {
    $line = $null
    try {
      $line = (docker exec $c cat /proc/1/schedstat 2>$null | Out-String).Trim()
    } catch {
      $line = $null
    }

    if ([string]::IsNullOrWhiteSpace($line)) {
      # 采不到就留空 —— 空洞本身就是数据
      $cells += @('', '', '')
    } else {
      $f = $line -split '\s+'
      if ($f.Count -ge 3) {
        $cells += @($f[0], $f[1], $f[2])
      } else {
        $cells += @('', '', '')
      }
    }
  }

  $sw.WriteLine(('{0},{1}' -f $ts, ($cells -join ',')))
  $sw.Flush()
  Start-Sleep -Milliseconds 2000
}

$sw.Close()
Write-Host "sched-probe 完成: $path"
