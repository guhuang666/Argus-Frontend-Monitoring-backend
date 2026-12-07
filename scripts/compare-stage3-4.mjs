/**
 * 两轮对照：run3（无限制，200 并发）vs run4（全局并发上限 16）。
 *
 * 用法：node scripts/compare-stage3-4.mjs
 */

import { existsSync, readFileSync } from 'node:fs';

function lines(file) {
  if (!existsSync(file)) return [];
  let text = readFileSync(file, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.split(/\r?\n/).filter((l) => l.trim() !== '');
}

/** 从 watch 日志的汇总行里抓分位数 */
function watchSummary(prefix) {
  const rows = lines(`./${prefix}-watch.log`);
  const re =
    /总发送 (\d+)\s+成功 (\d+)\s+失败 (\d+).*?发生重试 (\d+) 次.*?在途峰值 (\d+)/;
  const reDelay =
    /延迟（(\d+) 个样本）：avg ([\d.]+)ms\s+p50 (\d+)ms\s+p95 (\d+)ms\s+p99 (\d+)ms\s+max (\d+)ms/;

  let total = null;
  let delay = null;
  for (const line of rows) {
    const m = line.match(re);
    if (m) {
      total = { sent: +m[1], ok: +m[2], fail: +m[3], retry: +m[4], inflight: +m[5] };
    }
    const d = line.match(reDelay);
    if (d) {
      delay = {
        n: +d[1],
        avg: +d[2],
        p50: +d[3],
        p95: +d[4],
        p99: +d[5],
        max: +d[6],
      };
    }
  }
  // 停摆窗口：连续出现「0 条」的秒数
  const stallRe = /T\+(\d+)s\s+0\s*条/;
  const stalls = [];
  for (const line of rows) {
    const m = line.match(stallRe);
    if (m) stalls.push(+m[1]);
  }

  return { total, delay, stallSeconds: stalls.length };
}

/** host 日志：CPU 与磁盘队列统计 */
function hostStats(prefix) {
  const rows = [];
  for (const line of lines(`./${prefix}-host.log`)) {
    const f = line.split(',');
    if (f.length < 3 || f[0] === 'ts') continue;
    const cpu = Number(f[1]);
    const dq = Number(f[2]);
    if (!Number.isFinite(cpu) || !Number.isFinite(dq)) continue;
    rows.push({ cpu, dq });
  }
  if (rows.length === 0) return null;
  const cpus = rows.map((r) => r.cpu);
  const dqs = rows.map((r) => r.dq);
  return {
    n: rows.length,
    cpuAvg: cpus.reduce((a, b) => a + b, 0) / cpus.length,
    cpuMax: Math.max(...cpus),
    dqAvg: dqs.reduce((a, b) => a + b, 0) / dqs.length,
    dqMax: Math.max(...dqs),
    dqP95: [...dqs].sort((a, b) => a - b)[Math.floor(0.95 * dqs.length)],
    dqOver20: dqs.filter((v) => v >= 20).length,
  };
}

const pad = (s, n) => String(s).padEnd(n);
const fmt = (v, digits = 1) =>
  v === null || v === undefined ? '—' : Number(v).toFixed(digits);

const a = { watch: watchSummary('run3'), host: hostStats('run3') };
const b = { watch: watchSummary('run4'), host: hostStats('run4') };

const out = [];
out.push('══════  无限制(200 并发) vs 全局上限 16  ══════');
out.push('');
out.push(`${pad('指标', 22)}${pad('run3 · 无限制', 20)}${pad('run4 · 上限16', 20)}变化`);
out.push('─'.repeat(78));

function row(label, v3, v4, better) {
  let change = '';
  if (v3 !== null && v4 !== null && v3 !== 0 && Number.isFinite(v3) && Number.isFinite(v4)) {
    const ratio = v4 / v3;
    const pct = (ratio - 1) * 100;
    const dir = pct < 0 ? '↓' : '↑';
    const mark = better === 'lower' ? (pct < 0 ? ' ✅' : ' ❌') : '';
    change = `${dir}${Math.abs(pct).toFixed(0)}%${mark}`;
  }
  out.push(`${pad(label, 22)}${pad(v3 ?? '—', 20)}${pad(v4 ?? '—', 20)}${change}`);
}

// 延迟
if (a.watch.delay || b.watch.delay) {
  out.push('── 上报延迟 ──');
  row('p50 (ms)', a.watch.delay?.p50, b.watch.delay?.p50, 'lower');
  row('p95 (ms)', a.watch.delay?.p95, b.watch.delay?.p95, 'lower');
  row('p99 (ms)', a.watch.delay?.p99, b.watch.delay?.p99, 'lower');
  row('max (ms)', a.watch.delay?.max, b.watch.delay?.max, 'lower');
  row('avg (ms)', a.watch.delay?.avg, b.watch.delay?.avg, 'lower');
  row('失败数', a.watch.total?.fail, b.watch.total?.fail, 'lower');
  row('重试数', a.watch.total?.retry, b.watch.total?.retry, 'lower');
  row('零完成秒数', a.watch.stallSeconds, b.watch.stallSeconds, 'lower');
  out.push('');
}

// 资源
if (a.host || b.host) {
  out.push('── 宿主机资源 ──');
  row('CPU 均值 (%)', a.host && fmt(a.host.cpuAvg), b.host && fmt(b.host.cpuAvg));
  row('CPU 峰值 (%)', a.host && fmt(a.host.cpuMax), b.host && fmt(b.host.cpuMax));
  row('磁盘队列 峰值', a.host && fmt(a.host.dqMax, 0), b.host && fmt(b.host.dqMax, 0), 'lower');
  row('磁盘队列 p95', a.host && fmt(a.host.dqP95, 0), b.host && fmt(b.host.dqP95, 0), 'lower');
  row('dq>=20 的采样数', a.host?.dqOver20, b.host?.dqOver20, 'lower');
  out.push('');
}

out.push('══════ 结论 ══════');
const dq3 = a.host?.dqMax;
const dq4 = b.host?.dqMax;
const p99_3 = a.watch.delay?.p99;
const p99_4 = b.watch.delay?.p99;

if (dq3 !== undefined && dq4 !== undefined && dq3 > 0) {
  const ratio = dq4 / dq3;
  if (ratio < 0.5) {
    out.push(`✅ 磁盘队列峰值从 ${fmt(dq3, 0)} 降到 ${fmt(dq4, 0)}（${((1 - ratio) * 100).toFixed(0)}% 下降）`);
    out.push('   全局并发上限确实削平了写入峰值。');
  } else if (ratio < 0.9) {
    out.push(`◐ 磁盘队列从 ${fmt(dq3, 0)} 降到 ${fmt(dq4, 0)}，有改善但不彻底。`);
    out.push('   可以考虑再降并发，或同时调整 PG 参数。');
  } else {
    out.push(`❌ 磁盘队列从 ${fmt(dq3, 0)} 变成 ${fmt(dq4, 0)}，几乎没变化。`);
    out.push('   说明限制并发没有削平 IO 峰值 —— 需要换成 PG 参数方案。');
  }
} else {
  out.push('⚠ 磁盘队列数据不完整，无法判定');
}

if (p99_3 !== undefined && p99_4 !== undefined) {
  const ratio = p99_4 / p99_3;
  out.push('');
  if (ratio < 0.5) {
    out.push(`✅ api p99 从 ${p99_3}ms 降到 ${p99_4}ms（${((1 - ratio) * 100).toFixed(0)}% 下降）—— 上报延迟显著改善`);
  } else if (ratio < 0.9) {
    out.push(`◐ api p99 从 ${p99_3}ms 降到 ${p99_4}ms，改善但不彻底`);
  } else {
    out.push(`❌ api p99 从 ${p99_3}ms 变成 ${p99_4}ms —— 没有改善，说明并发不是主因`);
  }
}

console.log(out.join('\n'));
