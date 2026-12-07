/**
 * 第一阶段实验分析：把三路日志对齐到同一个 T+ 时间轴，输出结论。
 *
 * 三路：
 *   run2-watch.log  上报延迟逐秒（drill-watch-api.mjs）
 *   run2-host.log   宿主机 CPU% + 磁盘队列（不经过 docker，最可靠）
 *   run2-sched.log  api / worker / pg 的 /proc/1/schedstat
 *
 * 关键：schedstat 第二个字段是"已就绪但抢不到 CPU"的累计纳秒数。
 * 它在冲击窗口的增量，就是"抢不到 CPU"的直接证据 —— 而不是靠 CPU% 猜。
 *
 * 用法：node scripts/analyze-stage1.mjs
 */

import { existsSync, readFileSync } from 'node:fs';

function readLines(file) {
  if (!existsSync(file)) return [];
  let text = readFileSync(file, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.split(/\r?\n/).filter((l) => l.trim() !== '');
}

const PREFIX = process.argv[2] ?? 'run2';

const toSec = (hms) => {
  const [h, m, s] = hms.split(':').map(Number);
  return h * 3600 + m * 60 + s;
};
const fmtSec = (sec) => {
  const s = ((sec % 86400) + 86400) % 86400;
  return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), Math.floor(s % 60)]
    .map((v) => String(v).padStart(2, '0'))
    .join(':');
};

/* ───────────────── watch：延迟 ───────────────── */
const RE_WATCH = /T\+(\d+)s\s+(\d+)\s*条\s+avg\s+(\d+)ms\s+max\s+(\d+)ms.*?ok\s+(\d+)\s+fail\s+(\d+)\s+retry\s+(\d+)/;

const watchRows = [];
for (const line of readLines(`${PREFIX}-watch.log`)) {
  const m = line.match(RE_WATCH);
  if (!m) continue;
  watchRows.push({
    t: +m[1],
    n: +m[2],
    avg: +m[3],
    max: +m[4],
    ok: +m[5],
    fail: +m[6],
    retry: +m[7],
  });
}

/* ───────────────── host：CPU / 磁盘 ───────────────── */
const hostRows = [];
for (const line of readLines(`${PREFIX}-host.log`)) {
  const f = line.split(',');
  if (f.length < 3 || f[0] === 'ts') continue;
  const cpu = Number(f[1]);
  const dq = Number(f[2]);
  if (!Number.isFinite(cpu)) continue;
  hostRows.push({ clock: toSec(f[0]), cpu, dq });
}

/* ───────────────── sched：等待 CPU ───────────────── */
const schedRows = [];
for (const line of readLines(`${PREFIX}-sched.log`)) {
  const f = line.split(',');
  if (f.length < 10 || f[0] === 'ts') continue;
  const [apiRun, apiWait, wkRun, wkWait] = [f[1], f[2], f[4], f[5]].map(Number);
  if (!Number.isFinite(apiWait)) continue;
  schedRows.push({ clock: toSec(f[0]), apiRun, apiWait, wkRun, wkWait });
}

/* ───────── 时间轴：host 第一行 ≈ T+000 前 15 秒（脚本先启动采集再起 worker） ───────── */
let t0 = null;
if (hostRows.length > 0) t0 = hostRows[0].clock + 15;

if (t0 !== null) {
  for (const r of hostRows) r.t = Math.round(r.clock - t0);
  for (const r of schedRows) r.t = Math.round(r.clock - t0);
}

const inWin = (rows, a, b) => rows.filter((r) => r.t >= a && r.t <= b);
const mean = (arr) => (arr.length === 0 ? NaN : arr.reduce((s, v) => s + v, 0) / arr.length);
const pct = (arr, p) => {
  if (arr.length === 0) return NaN;
  const s = [...arr].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

/* ───────────────── 输出 ───────────────── */
const out = [];
const say = (s = '') => out.push(s);

say('══════ 第一阶段（不限优先级）分析 ══════');
say(`三路样本：watch ${watchRows.length} 秒 · host ${hostRows.length} 点 · sched ${schedRows.length} 点`);
if (t0 !== null) say(`T+000 ≈ ${fmtSec(t0)}（按 host 首行 + 15s 推算）`);
say();

if (watchRows.length > 0) {
  const totals = watchRows.reduce(
    (a, r) => ({ n: a.n + r.n, ok: a.ok + r.ok, fail: a.fail + r.fail, retry: a.retry + r.retry }),
    { n: 0, ok: 0, fail: 0, retry: 0 },
  );
  const maxes = watchRows.map((r) => r.max);

  say('── 一、上报延迟 ──');
  say(`请求 ${totals.n} · 成功 ${totals.ok} · 失败 ${totals.fail} · 重试 ${totals.retry}`);
  say(
    `单请求延迟 p50 ${pct(maxes, 50)}ms · p95 ${pct(maxes, 95)}ms · p99 ${pct(maxes, 99)}ms · max ${Math.max(...maxes)}ms`,
  );
  say();

  const stalls = watchRows.filter((r) => r.n === 0);
  if (stalls.length > 0) {
    const from = Math.min(...stalls.map((r) => r.t));
    const to = Math.max(...stalls.map((r) => r.t));
    say(`⚠ 零完成的秒数：${stalls.length} 秒，区间 T+${from} ~ T+${to}（连续 ${to - from + 1} 秒）`);
  } else {
    say('零完成的秒数：0（本次没有出现停摆窗口）');
  }

  const slow = [...watchRows].sort((a, b) => b.max - a.max).slice(0, 5);
  say('单秒最慢 5 名：');
  for (const r of slow) say(`   T+${String(r.t).padStart(3)}s  ${r.n} 条  avg ${r.avg}ms  max ${r.max}ms`);
  say();

  /* 冲击窗口 = 最慢那一秒前后各 5 秒 */
  const worst = slow[0];
  const a = worst.t - 5;
  const b = worst.t + 5;
  say(`── 二、冲击窗口 T+${a} ~ T+${b}（以最慢一秒为中心）──`);

  const hWin = inWin(hostRows, a, b);
  const hBase = inWin(hostRows, Math.max(0, a - 40), a - 10);
  if (hWin.length > 0) {
    say(
      `宿主机 CPU：窗口均值 ${mean(hWin.map((r) => r.cpu)).toFixed(1)}% 峰值 ${Math.max(...hWin.map((r) => r.cpu)).toFixed(1)}%` +
        `  |  之前基线均值 ${mean(hBase.map((r) => r.cpu)).toFixed(1)}%`,
    );
    say(
      `磁盘队列深度：窗口峰值 ${Math.max(...hWin.map((r) => r.dq)).toFixed(2)}` +
        `  |  之前基线均值 ${mean(hBase.map((r) => r.dq)).toFixed(2)}`,
    );
  } else {
    say('宿主机数据在该窗口缺失');
  }

  /* schedstat 增量：窗口内每秒等待时间 */
  if (schedRows.length > 1) {
    const rate = (rows, key) => {
      const w = inWin(rows, a, b);
      if (w.length < 2) return NaN;
      const d = w[w.length - 1][key] - w[0][key];
      return d / (w.length - 1) / 1e9; // 秒/秒
    };
    const baseRate = (rows, key) => {
      const w = inWin(rows, Math.max(0, a - 40), a - 10);
      if (w.length < 2) return NaN;
      const d = w[w.length - 1][key] - w[0][key];
      return d / (w.length - 1) / 1e9;
    };

    say();
    say('CPU 等待时间（schedstat 第二字段，秒/秒 >1 说明多线程同时在等）：');
    for (const [name, key] of [
      ['api', 'apiWait'],
      ['worker', 'wkWait'],
    ]) {
      const w = rate(schedRows, key);
      const bs = baseRate(schedRows, key);
      const ratio = w > 0 && Number.isFinite(bs) ? (bs > 0 ? (w / bs).toFixed(1) : '∞') : '-';
      say(
        `  ${name.padEnd(7)} 窗口 ${Number.isFinite(w) ? w.toFixed(3) : '无数据'}  基线 ${Number.isFinite(bs) ? bs.toFixed(3) : '无数据'}  放大 ${ratio}×`,
      );
    }

    const runRate = (rows, key) => {
      const w = inWin(rows, a, b);
      if (w.length < 2) return NaN;
      return (w[w.length - 1][key] - w[0][key]) / (w.length - 1) / 1e9;
    };
    say();
    say('实际占用 CPU（schedstat 第一字段，秒/秒）：');
    say(
      `  api    ${Number.isFinite(runRate(schedRows, 'apiRun')) ? runRate(schedRows, 'apiRun').toFixed(3) : '无数据'}` +
        `    worker ${Number.isFinite(runRate(schedRows, 'wkRun')) ? runRate(schedRows, 'wkRun').toFixed(3) : '无数据'}`,
    );
  }

  say();
  say('── 三、采集空档检测 ──');
  for (const [name, rows] of [
    ['host ', hostRows],
    ['sched', schedRows],
  ]) {
    let maxGap = 0;
    let at = -1;
    for (let i = 1; i < rows.length; i++) {
      const g = rows[i].clock - rows[i - 1].clock;
      if (g > maxGap) {
        maxGap = g;
        at = rows[i - 1].t ?? 0;
      }
    }
    say(`  ${name} 最大采样间隔 ${maxGap.toFixed(1)}s（出现在 T+${at}）`);
  }
}

say();
say('══════ 结论 ══════');
say('（由数据决定，见上面对照）');

console.log(out.join('\n'));
