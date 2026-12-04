/**
 * 演练：PG 侧指标采集。和 drill-watch-api.mjs 配合，用来归因延迟。
 *
 * 用法：
 *   node scripts/drill-pg-probe.mjs
 *
 * 和 watch-api 同时启动（几秒内），两份日志的 T+ 时间轴就能对齐。
 *
 * ── 为什么只查 pg_stat_* 视图 ─────────────────────────────────────────────
 * 它们全是内存里的计数器，单次采集 <1ms，不会自己污染实验。
 * 刻意不查 `count(*) FROM error_events WHERE processed_at IS NULL` ——
 * 那个在 20 万行的分区表上要扫全部 40 个分区，每 2 秒一次会显著增加 PG 负载，
 * 观测行为本身变成被测对象。要看积压量请用单独的 psql 命令按需查。
 *
 * 环境变量：
 *   INTERVAL   采样间隔 ms        默认 2000
 *   DURATION   跑多少秒           默认 0（一直跑，直到 Ctrl+C）
 *   CONTAINER  PG 容器名          默认 argus-postgres-1
 *   DB         数据库名           默认 argus
 *   LOG_FILE   日志文件           默认 pg-<启动时间>.log；设为 off 则只打控制台
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';

const INTERVAL = Number(process.env.INTERVAL ?? 2000);
const DURATION = Number(process.env.DURATION ?? 0);
const CONTAINER = process.env.CONTAINER ?? 'argus-postgres-1';
const DB = process.env.DB ?? 'argus';

const LOG_FILE =
  process.env.LOG_FILE === 'off'
    ? ''
    : (process.env.LOG_FILE ??
      `pg-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.log`);

let logBroken = false;
function say(line = '') {
  console.log(line);
  if (LOG_FILE === '') return;
  try {
    appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch (e) {
    if (!logBroken) {
      logBroken = true;
      console.error(`⚠️ 写日志失败（后续只打控制台）: ${e.message}`);
    }
  }
}

if (LOG_FILE !== '') {
  try {
    // UTF-8 BOM：不加的话 Windows PowerShell 的 Get-Content 会按 GBK 解码
    writeFileSync(LOG_FILE, '\uFEFF', 'utf8');
  } catch (e) {
    console.error(`⚠️ 无法创建日志文件 ${LOG_FILE}: ${e.message}`);
  }
}

// 6 个值，逗号分隔：
//   active        当前活跃查询数
//   wal           正在等 WAL 刷盘（fsync）的会话数
//   lock          正在等锁的会话数
//   ckpt_req      WAL 量触发的强制 checkpoint 累计次数
//   ckpt_timed    定时触发的 checkpoint 累计次数
//   buf_backend   backend 自己被迫刷脏页的累计次数
const SQL = `
SELECT
  (SELECT count(*) FROM pg_stat_activity
    WHERE datname = current_database() AND state = 'active'),
  (SELECT count(*) FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event IN ('WALWrite','WALWriteLock')),
  (SELECT count(*) FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'),
  (SELECT checkpoints_req   FROM pg_stat_bgwriter),
  (SELECT checkpoints_timed FROM pg_stat_bgwriter),
  (SELECT buffers_backend   FROM pg_stat_bgwriter)
`;

function sample() {
  const out = execFileSync(
    'docker',
    ['exec', CONTAINER, 'psql', '-U', 'argus', '-d', DB, '-t', '-A', '-F', ',', '-c', SQL],
    { encoding: 'utf8', timeout: 8000 },
  ).trim();

  const parts = out.split(',').map((s) => s.trim());
  if (parts.length !== 6) {
    throw new Error(`期望 6 个值，实际 ${parts.length} 个: ${out}`);
  }
  const [active, wal, lock, ckptReq, ckptTimed, bufBackend] = parts;
  return { active, wal, lock, ckptReq, ckptTimed, bufBackend };
}

const t0 = Date.now();
const el = () => ((Date.now() - t0) / 1000).toFixed(0).padStart(3, '0');
const clock = () => new Date().toTimeString().slice(0, 8);

say(`PG 采集   容器=${CONTAINER}  库=${DB}  间隔=${INTERVAL}ms  时长=${DURATION > 0 ? DURATION + 's' : '直到 Ctrl+C'}`);
say(`日志：${LOG_FILE === '' ? '(仅控制台)' : LOG_FILE}`);
say(`列含义：active=活跃查询  wal=等WAL刷盘  lock=等锁  ckpt_req=强制checkpoint累计  ckpt_timed=定时checkpoint累计  buf_backend=backend自刷脏页累计`);
say('');
say(`时刻      T+      active   wal  lock  ckpt_req  ckpt_timed  buf_backend`);

let stopped = false;
let timer = null;
let durationTimer = null;

function tick() {
  if (stopped) return;
  try {
    const s = sample();
    say(
      `${clock()}  T+${el()}s   ` +
        `${String(s.active).padStart(6)}  ` +
        `${String(s.wal).padStart(4)}  ` +
        `${String(s.lock).padStart(4)}  ` +
        `${String(s.ckptReq).padStart(8)}  ` +
        `${String(s.ckptTimed).padStart(10)}  ` +
        `${String(s.bufBackend).padStart(11)}`,
    );
  } catch (e) {
    say(`${clock()}  T+${el()}s   ✗ 采集失败: ${String(e.message ?? e).slice(0, 160)}`);
  }
}

tick();
timer = setInterval(tick, INTERVAL);

function finish(code = 0) {
  if (stopped) return;
  stopped = true;
  clearInterval(timer);
  if (durationTimer) clearTimeout(durationTimer);
  say('');
  say('==== 采集结束 ====');
  if (LOG_FILE !== '') say(`日志文件：${LOG_FILE}`);
  // 不用 process.exit()：会丢掉未 flush 的 stdout
  process.exitCode = code;
}

process.on('SIGINT', () => finish(0));
process.on('SIGTERM', () => finish(0));

if (DURATION > 0) {
  durationTimer = setTimeout(() => finish(0), DURATION * 1000);
}
