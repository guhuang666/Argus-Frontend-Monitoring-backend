/**
 * 边上报边观察：worker 处理积压时，单条上报请求受到的影响。
 *
 * 用法：
 *   1. 先跑这个脚本（它会持续上报，每秒一行）
 *   2. 另开窗口启动 worker
 *   3. 观察 T+xxx 那几行的延迟突变
 *   4. Ctrl+C 结束，打印整体分位数
 *
 *   node scripts/drill-watch-api.mjs
 *
 * 环境变量：
 *   RATE      每秒上报几条        默认 3（低速率，避免自己成为压力源）
 *   DURATION  跑多少秒            默认 0（一直跑，直到 Ctrl+C）
 *   RETRIES   单条最大重试次数    默认 2
 *   TIMEOUT   单次超时 ms         默认 10000
 *   LOG_FILE  日志文件名          默认 watch-<启动时间>.log；设为 off 则只打控制台
 *   ARGUS_BASE 默认 http://127.0.0.1:3000
 *
 * 产出：同目录下的 watch-<时间戳>.log，内容与控制台一致（含最终汇总）。
 */

import { appendFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

const BASE = process.env.ARGUS_BASE ?? 'http://127.0.0.1:3000';
const RATE = Math.max(1, Number(process.env.RATE ?? 3));
const DURATION = Number(process.env.DURATION ?? 0);
const RETRIES = Number(process.env.RETRIES ?? 2);
const TIMEOUT = Number(process.env.TIMEOUT ?? 10000);

/**
 * 日志文件：默认按启动时间生成一个新文件（每次实验一份，不覆盖旧结果）。
 *   LOG_FILE=xxx.log   指定文件名（会先清空）
 *   LOG_FILE=off       不写文件，只打控制台
 */
const LOG_FILE =
  process.env.LOG_FILE === 'off'
    ? ''
    : (process.env.LOG_FILE ??
      `watch-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.log`);

let logBroken = false;

/** 同时打控制台和文件。同步追加：每秒才一行，开销可以忽略。 */
function say(line = '') {
  console.log(line);
  if (LOG_FILE === '') return;
  try {
    appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch (e) {
    // 只报一次，避免每秒刷一行错误把控制台淹掉
    if (!logBroken) {
      logBroken = true;
      console.error(`⚠️ 写日志失败（后续只打控制台）: ${e.message}`);
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pickKey() {
  const files = readdirSync('.').filter((f) => /^drill-tenants-.*\.json$/.test(f)).sort();
  if (files.length === 0) throw new Error('没找到 drill-tenants-*.json');
  const { tenants } = JSON.parse(readFileSync(files.at(-1), 'utf8'));
  const key = tenants[0]?.projects[0]?.publicKey;
  if (!key) throw new Error('tenants 文件里没有 publicKey');
  return { key, file: files.at(-1) };
}

const { key: KEY, file } = pickKey();

// 每次实验从空文件开始，避免和上一次的结果混在一起。
// 开头写 UTF-8 BOM：不加的话，Windows PowerShell 5.1 的 Get-Content
// 会按 GBK 解码，中文全变乱码。BOM 对 VS Code / 记事本无害。
if (LOG_FILE !== '') {
  try {
    writeFileSync(LOG_FILE, '\uFEFF', 'utf8');
  } catch (e) {
    console.error(`⚠️ 无法创建日志文件 ${LOG_FILE}: ${e.message}`);
  }
}

const STACK =
  'TypeError: watch\n' +
  '    at renderSummary (http://127.0.0.1:3000/assets/index-a1b2c3.js:348:13)';

function isRetryable(status) {
  return status === 429 || status === 408 || status >= 500;
}

// ── 计分板 ──────────────────────────────────────────────────────────────
const t0 = Date.now();
const el = () => ((Date.now() - t0) / 1000).toFixed(0).padStart(3, '0');

/** 全局累计 */
const all = { sent: 0, ok: 0, fail: 0, dup: 0, retries: 0, latencies: [] };
/** 当前这一秒 */
let sec = { sent: 0, ok: 0, fail: 0, retries: 0, latencies: [], maxInFlight: 0 };
let inFlight = 0;
let inFlightPeak = 0;
let stopped = false;

/**
 * 发一条，带重试，返回最终耗时（含重试等待）。
 * 延迟统计用【最后一次尝试】的往返时间 —— 它才是"服务端此刻有多慢"的度量；
 * 含重试的总耗时单独算在 retries 里，否则一次超时会把平均拉爆。
 */
async function postOne() {
  const eventId = `watch-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const body = JSON.stringify({
    event_id: eventId,
    mechanism: 'onerror',
    type: 'TypeError',
    message: `TypeError: watch ${el()}`,
    stack: STACK,
  });

  inFlight++;
  inFlightPeak = Math.max(inFlightPeak, inFlight);
  sec.maxInFlight = Math.max(sec.maxInFlight, inFlight);

  let lastStatus = 0;
  let lastMs = 0;
  let usedRetries = 0;

  try {
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      const startedAt = performance.now();
      let status = 0;
      let text = '';

      try {
        const res = await fetch(`${BASE}/api/v1/error`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-argus-key': KEY },
          body,
          signal: AbortSignal.timeout(TIMEOUT),
        });
        status = res.status;
        text = await res.text();
      } catch {
        status = 0;
      }

      lastMs = performance.now() - startedAt;
      lastStatus = status;

      // 记录延迟：只统计"拿到了响应"的，网络错误不算延迟
      if (status > 0) {
        all.latencies.push(lastMs);
        sec.latencies.push(lastMs);
      }

      const retryable = status === 0 || isRetryable(status);
      if (!retryable || attempt >= RETRIES) {
        if (status >= 200 && status < 300) {
          all.ok++;
          sec.ok++;
          try {
            if (JSON.parse(text)?.duplicate === true) all.dup++;
          } catch {
            /* ignore */
          }
        } else {
          all.fail++;
          sec.fail++;
        }
        break;
      }

      usedRetries++;
      all.retries++;
      sec.retries++;
      await sleep(300 * 2 ** attempt);
    }
  } finally {
    inFlight--;
    all.sent++;
    sec.sent++;
  }

  return { lastStatus, lastMs, usedRetries };
}

function pct(arr, p) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100));
  return sorted[idx];
}

// ── 每秒打一行 ──────────────────────────────────────────────────────────
const ticker = setInterval(() => {
  if (sec.sent === 0 && sec.latencies.length === 0) {
    say(
      `T+${el()}s   0 条              ` +
      `在途 ${inFlight}（峰值 ${inFlightPeak}）`,
    );
    return;
  }

  const avg =
    sec.latencies.length > 0
      ? (sec.latencies.reduce((a, b) => a + b, 0) / sec.latencies.length).toFixed(0)
      : '-';
  const max = sec.latencies.length > 0 ? Math.max(...sec.latencies).toFixed(0) : '-';

  say(
    `T+${el()}s   ${String(sec.sent).padStart(2)} 条  ` +
    `avg ${String(avg).padStart(4)}ms  max ${String(max).padStart(4)}ms  ` +
    `ok ${String(sec.ok).padStart(2)}  fail ${String(sec.fail).padStart(2)}  ` +
    `retry ${sec.retries}  在途 ${inFlight}（峰值 ${inFlightPeak}）`,
  );

  sec = { sent: 0, ok: 0, fail: 0, retries: 0, latencies: [], maxInFlight: 0 };
}, 1000);

// ── 按固定速率发送 ──────────────────────────────────────────────────────
const intervalMs = 1000 / RATE;
let sendTimer = null;
let paused = false;

sendTimer = setInterval(async () => {
  if (stopped || paused) return;
  // 背压：在途超过 50 条就暂停这一轮，避免把自己堆成压力源
  if (inFlight > 50) {
    paused = true;
    setTimeout(() => {
      paused = false;
    }, intervalMs * 5);
    return;
  }
  void postOne();
}, intervalMs);

function finish(code = 0) {
  if (stopped) return;
  stopped = true;
  clearInterval(ticker);
  clearInterval(sendTimer);
  if (durationTimer) clearTimeout(durationTimer);

  // 把最后不满一秒的那部分也打出来 —— 否则 Ctrl+C 之前那 1~2 秒的数据会丢
  if (sec.sent > 0 || sec.latencies.length > 0) {
    const avgSec =
      sec.latencies.length > 0
        ? (sec.latencies.reduce((a, b) => a + b, 0) / sec.latencies.length).toFixed(0)
        : '-';
    const maxSec = sec.latencies.length > 0 ? Math.max(...sec.latencies).toFixed(0) : '-';
    say(
      `T+${el()}s   ${String(sec.sent).padStart(2)} 条  ` +
      `avg ${String(avgSec).padStart(4)}ms  max ${String(maxSec).padStart(4)}ms  ` +
      `ok ${String(sec.ok).padStart(2)}  fail ${String(sec.fail).padStart(2)}  ` +
      `retry ${sec.retries}  在途 ${inFlight}（峰值 ${inFlightPeak}）   ← 结束前的零头`,
    );
  }

  const l = all.latencies;
  say('');
  say('==== 汇总 ====');
  say(`总发送 ${all.sent}   成功 ${all.ok}   失败 ${all.fail}   其中 duplicate=${all.dup}`);
  say(`发生重试 ${all.retries} 次   在途峰值 ${inFlightPeak}`);
  if (l.length > 0) {
    const avg = (l.reduce((a, b) => a + b, 0) / l.length).toFixed(1);
    say(
      `延迟（${l.length} 个样本）：` +
      `avg ${avg}ms   p50 ${pct(l, 50).toFixed(0)}ms   ` +
      `p95 ${pct(l, 95).toFixed(0)}ms   p99 ${pct(l, 99).toFixed(0)}ms   ` +
      `max ${Math.max(...l).toFixed(0)}ms`,
    );
  }
  if (LOG_FILE !== '') say(`日志文件：${LOG_FILE}`);

  // 不用 process.exit()：那会丢掉尚未 flush 的 stdout，
  // 输出被重定向到文件时最容易丢的恰恰是最后几行（往往是汇总）。
  // 设 exitCode 后让事件循环自然跑空即可。
  process.exitCode = code;
}

process.on('SIGINT', () => finish(0));
process.on('SIGTERM', () => finish(0));

say(`目标：${BASE}`);
say(`租户：${file}`);
say(`日志：${LOG_FILE === '' ? '(仅控制台)' : LOG_FILE}`);
say(`速率：${RATE} 条/秒   超时：${TIMEOUT}ms   重试：${RETRIES} 次`);
say(`\n现在另开一个窗口启动 worker，观察下面这些行的延迟突变：`);
say(`  docker compose -f docker-compose.yml start worker\n`);
say(`T+000s 开始，Ctrl+C 结束并打印汇总\n`);

let durationTimer = null;
if (DURATION > 0) {
  durationTimer = setTimeout(() => finish(0), DURATION * 1000);
}