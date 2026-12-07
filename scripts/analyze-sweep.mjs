/**
 * 并发上限扫描分析：16 / 32 / 64 三组对照。
 *
 * 时间轴对齐方式（上一轮实验的教训）：
 *   T+000 **不是**"脚本发起启动的时刻"，而是 worker 日志里出现
 *   「全局消费并发上限」那一行的时间戳 —— 进程启动本身受磁盘 IO 影响，
 *   上一轮就因为这一点错位了 4 分 19 秒，得出过完全相反的结论。
 *
 * 统计窗口 = [T+000, worker 日志最后一行]。worker 每消费一批打一行"已消费"，
 * 所以末行 ≈ 消费结束，窗口正好覆盖"worker 真正在跑"的时段。
 *
 * 用法：node scripts/analyze-sweep.mjs
 */

import { existsSync, readFileSync } from 'node:fs';

function lines(file) {
  if (!existsSync(file)) return [];
  let text = readFileSync(file, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.split(/\r?\n/).filter((l) => l.trim() !== '');
}

const secOf = (hms) => {
  const [h, m, s] = hms.split(':').map(Number);
  return h * 3600 + m * 60 + s;
};

/** 从 worker 日志取 T+000 与结束时刻（都是当天秒数） */
function workerWindow(prefix) {
  const rows = lines(`./${prefix}-worker.log`);
  let t0 = null;
  let tEnd = null;
  const reLine = /^\[(\d{2}:\d{2}:\d{2}\.\d{3})\]/;

  for (const line of rows) {
    const m = line.match(reLine);
    if (!m) continue;
    const sec = secOf(m[1]);
    if (line.includes('全局消费并发上限')) t0 = sec; // 取最后一次：日志可能被追加
    // 末行时间不断更新，最后停在消费结束时
    tEnd = sec;
  }
  return { t0, tEnd };
}

/** 宿主机采集：窗口内的 CPU / 磁盘队列 */
function hostInWindow(prefix, t0, tEnd) {
  const rows = [];
  for (const line of lines(`./${prefix}-host.log`)) {
    const f = line.split(',');
    if (f.length < 3 || f[0] === 'ts') continue;
    const sec = secOf(f[0].split('.')[0]);
    const cpu = Number(f[1]);
    const dq = Number(f[2]);
    if (!Number.isFinite(cpu) || !Number.isFinite(dq)) continue;
    // 跨零点忽略：本次实验都在同一天内
    if (t0 !== null && tEnd !== null && sec >= t0 && sec <= tEnd + 2) {
      rows.push({ cpu, dq });
    }
  }
  if (rows.length === 0) return null;

  const cpus = rows.map((r) => r.cpu);
  const dqs = rows.map((r) => r.dq).sort((a, b) => a - b);
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;

  return {
    n: rows.length,
    cpuAvg: avg(cpus),
    cpuMax: Math.max(...cpus),
    dqAvg: avg(dqs),
    dqMax: dqs[dqs.length - 1],
    dqP95: dqs[Math.min(dqs.length - 1, Math.floor(0.95 * dqs.length))],
    dqOver10: dqs.filter((v) => v >= 10).length,
  };
}

/** 上报延迟：读 watch 日志的汇总行（按请求统计，最准） */
function watchSummary(prefix) {
  const rows = lines(`./${prefix}-watch.log`);
  const reTotal = /总发送 (\d+)\s+成功 (\d+)\s+失败 (\d+).*?发生重试 (\d+) 次.*?在途峰值 (\d+)/;
  const reDelay =
    /延迟（(\d+) 个样本）：avg ([\d.]+)ms\s+p50 (\d+)ms\s+p95 (\d+)ms\s+p99 (\d+)ms\s+max (\d+)ms/;

  let total = null;
  let delay = null;
  let stalls = 0;

  for (const line of rows) {
    const m = line.match(reTotal);
    if (m) total = { sent: +m[1], ok: +m[2], fail: +m[3], retry: +m[4], inflight: +m[5] };
    const d = line.match(reDelay);
    if (d) delay = { n: +d[1], avg: +d[2], p50: +d[3], p95: +d[4], p99: +d[5], max: +d[6] };
    if (/T\+\d+s\s+0\s*条/.test(line)) stalls += 1;
  }
  return { total, delay, stalls };
}

const PREFIXES = ['s16', 's32', 's64'];
const data = PREFIXES.map((p) => {
  const win = workerWindow(p);
  return {
    prefix: p,
    conc: p.replace('s', ''),
    win,
    host: win.t0 !== null && win.tEnd !== null ? hostInWindow(p, win.t0, win.tEnd) : null,
    watch: watchSummary(p),
  };
});

const pad = (s, n) => String(s).padEnd(n);
const num = (v, d = 1) => (v === null || v === undefined || Number.isNaN(v) ? '—' : Number(v).toFixed(d));

const out = [];
out.push('══════ 并发上限扫描：16 / 32 / 64 ══════');
out.push('');
out.push(
  pad('指标', 20) + pad('16', 16) + pad('32', 16) + pad('64', 16),
);
out.push('─'.repeat(68));

for (const d of data) {
  const dur =
    d.win.t0 !== null && d.win.tEnd !== null ? (d.win.tEnd - d.win.t0).toFixed(0) + 's' : '—';
  d.dur = dur;
}

function row(label, getter) {
  out.push(pad(label, 20) + data.map((d) => pad(getter(d), 16)).join(''));
}

row('worker 运行时长', (d) => d.dur);
row('CPU 均值', (d) => (d.host ? num(d.host.cpuAvg) + '%' : '—'));
row('CPU 峰值', (d) => (d.host ? num(d.host.cpuMax) + '%' : '—'));
out.push('');
row('磁盘队列 峰值', (d) => (d.host ? num(d.host.dqMax, 0) : '—'));
row('磁盘队列 p95', (d) => (d.host ? num(d.host.dqP95, 1) : '—'));
row('磁盘队列 均值', (d) => (d.host ? num(d.host.dqAvg, 2) : '—'));
row('dq>=10 采样数', (d) => (d.host ? String(d.host.dqOver10) : '—'));
out.push('');
row('p50 (ms)', (d) => (d.watch.delay ? String(d.watch.delay.p50) : '—'));
row('p95 (ms)', (d) => (d.watch.delay ? String(d.watch.delay.p95) : '—'));
row('p99 (ms)', (d) => (d.watch.delay ? String(d.watch.delay.p99) : '—'));
row('max (ms)', (d) => (d.watch.delay ? String(d.watch.delay.max) : '—'));
row('avg (ms)', (d) => (d.watch.delay ? num(d.watch.delay.avg) : '—'));
row('失败 / 重试', (d) =>
  d.watch.total ? `${d.watch.total.fail} / ${d.watch.total.retry}` : '—',
);
row('零完成秒数', (d) => String(d.watch.stalls));

out.push('');
out.push('── 时间轴校正 ──');
for (const d of data) {
  const t0 = d.win.t0 !== null ? String(Math.floor(d.win.t0 / 3600)).padStart(2, '0') + ':' +
    String(Math.floor((d.win.t0 % 3600) / 60)).padStart(2, '0') + ':' +
    String(d.win.t0 % 60).padStart(2, '0') : '未取到';
  out.push(`  ${d.prefix}: T+000 = ${t0}（取自 worker 日志「全局消费并发上限」那一行）`);
}

console.log(out.join('\n'));
