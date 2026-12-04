/**
 * 演练：多项目并发灌流量，制造归并队列积压。
 *
 * 前置：
 *   1. worker 已停        docker compose stop worker
 *   2. 限流已关或调大      RATE_LIMIT_ENABLED=false  /  projects.rate_limit_per_sec
 *   3. 租户已创建          node scripts/drill-create-tenants.mjs
 *
 * 用法：
 *   node scripts/drill-flood.mjs [tenants.json]
 *
 * 环境变量：
 *   PER_PROJECT     每个项目上报多少条        默认 500
 *   GROUPS          每个项目制造几个不同指纹  默认 1（1 = 同一错误重复，测批量归并）
 *   LIMIT_PROJECTS  只用前 N 个项目           默认全部（冒烟测试用）
 *   CONCURRENCY     全局并发请求数            默认 10
 *   MODE            batch | single            默认 batch
 *   BATCH           每批条数，上限 50         默认 50
 */

import { readFileSync, readdirSync } from 'node:fs';

const BASE = process.env.ARGUS_BASE ?? 'http://127.0.0.1:3000';
const PER_PROJECT = Number(process.env.PER_PROJECT ?? 500);
const GROUPS = Math.max(1, Number(process.env.GROUPS ?? 1));
const LIMIT_PROJECTS = Number(process.env.LIMIT_PROJECTS ?? 0);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 10);
const MODE = process.env.MODE ?? 'batch';
const BATCH = Math.min(Math.max(1, Number(process.env.BATCH ?? 50)), 50);
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS ?? 15000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resolveTenantsFile() {
  if (process.argv[2]) return process.argv[2];
  const files = readdirSync('.').filter((f) => /^drill-tenants-.*\.json$/.test(f));
  if (files.length === 0) {
    throw new Error('没找到 drill-tenants-*.json，先跑 drill-create-tenants.mjs');
  }
  return files.sort().at(-1);
}

const file = resolveTenantsFile();
const { tenants } = JSON.parse(readFileSync(file, 'utf8'));

let keys = tenants.map((t) => t.projects[0]?.publicKey).filter(Boolean);
if (LIMIT_PROJECTS > 0) keys = keys.slice(0, LIMIT_PROJECTS);
if (keys.length === 0) throw new Error(`${file} 里没有可用的 publicKey`);

// ── 指纹素材：同一个 type/message/stack → 同一个 fingerprint ─────────────
// 注意：指纹输入是 type + message + 前 3 帧，所以这三样必须稳定，
// 否则每条事件都会新建一个 error_group（20 万条 = 20 万行，会误导演练结论）。
const STACK =
  'TypeError: drill\n' +
  '    at renderSummary (http://127.0.0.1:3000/assets/index-a1b2c3.js:348:13)\n' +
  '    at dispatch (http://127.0.0.1:3000/assets/index-a1b2c3.js:120:7)';

function makeEvent(keyId, group, seq) {
  return {
    event_id: `drill-${keyId}-${group}-${seq}-${crypto.randomUUID()}`,
    mechanism: 'onerror',
    type: 'TypeError',
    // group 影响指纹：GROUPS=1 时全部同指纹，GROUPS=5 时分成 5 组
    message: `TypeError: can't read property 'id' of undefined [g${group}]`,
    stack: STACK,
    // 不传 timestamp：让服务端用 now()，保证落在已建好的分区里
  };
}

// ── 拆任务：一个任务 = 一次 HTTP 请求 ────────────────────────────────────
const step = MODE === 'single' ? 1 : BATCH;
const tasks = [];
for (const [idx, key] of keys.entries()) {
  const keyId = String(idx).padStart(3, '0');
  const batches = Math.ceil(PER_PROJECT / step);
  for (let b = 0; b < batches; b++) {
    tasks.push({
      key,
      keyId,
      batchIndex: b,
      size: Math.min(step, PER_PROJECT - b * step),
      baseSeq: b * step,
    });
  }
}

const totalEvents = keys.length * PER_PROJECT;
console.log(`租户文件：${file}`);
console.log(`项目数：${keys.length}   每项目：${PER_PROJECT} 条   总事件：${totalEvents}`);
console.log(`每项目分组数：${GROUPS}（共约 ${keys.length * GROUPS} 个问题）`);
console.log(`模式：${MODE}（每请求 ${step} 条）   总请求：${tasks.length}   并发：${CONCURRENCY}`);
console.log(`超时：${TIMEOUT_MS}ms\n`);

// ── 统计 ────────────────────────────────────────────────────────────────
const stat = { ok: 0, dup: 0, limited: 0, bad: 0, err: 0, events: 0 };
const errSamples = [];
const t0 = Date.now();

function buildRequest(t) {
  const events = [];
  for (let i = 0; i < t.size; i++) {
    const seq = t.baseSeq + i;
    events.push(makeEvent(t.keyId, seq % GROUPS, seq));
  }
  const isSingle = MODE === 'single';
  return {
    url: `${BASE}${isSingle ? '/api/v1/error' : '/api/v1/error/batch'}`,
    body: JSON.stringify(isSingle ? events[0] : { events }),
  };
}

async function send(task, attempt = 0) {
  const { url, body } = buildRequest(task);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-argus-key': task.key },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    stat.err++;
    if (errSamples.length < 3) errSamples.push(`${e.name}: ${e.message}`);
    return;
  }

  // 一次读完 body（不要先 arrayBuffer 再 clone，那样必然抛错）
  let text = '';
  try {
    text = await res.text();
  } catch {
    /* body 读不出来就算了，状态码已经拿到 */
  }

  if (res.status === 201 || res.status === 202) {
    stat.ok++;
    stat.events += task.size;
    if (text) {
      try {
        const j = JSON.parse(text);
        if (typeof j?.duplicates === 'number') stat.dup += j.duplicates;
      } catch {
        /* 非 JSON 响应，忽略 */
      }
    }
    return;
  }

  if (res.status === 429) {
    stat.limited++;
    if (attempt >= 3) return;
    const wait = Math.max(1, Number(res.headers.get('retry-after') ?? 1));
    await sleep(wait * 1000);
    return send(task, attempt + 1);
  }

  if (res.status === 400) {
    stat.bad++;
    if (errSamples.length < 3) errSamples.push(`400: ${text.slice(0, 200)}`);
    return;
  }

  stat.err++;
  if (errSamples.length < 3) errSamples.push(`${res.status}: ${text.slice(0, 200)}`);
}

// ── 进度 ────────────────────────────────────────────────────────────────
let finished = 0;
const timer = setInterval(() => {
  const sec = (Date.now() - t0) / 1000;
  console.log(
    `  ${finished}/${tasks.length} 请求 | events=${stat.events} ok=${stat.ok} ` +
    `429=${stat.limited} 400=${stat.bad} err=${stat.err} | ${(stat.events / sec).toFixed(0)} events/s`,
  );
}, 2000);

// ── 并发池 ──────────────────────────────────────────────────────────────
let cursor = 0;
await Promise.all(
  Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const task = tasks[cursor++];
      await send(task);
      finished++;
    }
  }),
);
clearInterval(timer);

const sec = ((Date.now() - t0) / 1000).toFixed(1);
console.log('\n==== 完成 ====');
console.log(`耗时 ${sec}s`);
console.log(`成功请求 ${stat.ok}   入库事件 ${stat.events}   重复 ${stat.dup}`);
console.log(`429=${stat.limited}   400=${stat.bad}   网络/其他错误=${stat.err}`);
console.log(`吞吐 ${(stat.events / sec).toFixed(0)} events/s`);

if (errSamples.length > 0) {
  console.log('\n错误样本：');
  for (const s of errSamples) console.log(`  ${s}`);
}
if (stat.limited > 0) {
  console.log('\n⚠️ 出现 429：限流没关干净，或改库后还没过 30 秒缓存');
}
if (stat.ok === 0) {
  console.log('\n❌ 一个请求都没成功，先查 api 是否健康：');
  console.log(`   curl ${BASE}/api/v1/health/ready`);
}

console.log(`
下一步：
  1. 看积压：docker exec argus-redis-1 redis-cli --scan --pattern "bull:error-events-*:wait"
  2. 看待归并：docker exec argus-postgres-1 psql -U argus -d argus -c "SELECT count(*) FROM error_events WHERE processed_at IS NULL"
  3. 恢复 worker：docker compose -f docker-compose.yml start worker
`);