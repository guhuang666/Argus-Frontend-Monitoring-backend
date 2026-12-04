/**
 * 补扫：把「入库了但没被归并」的事件重新入队。
 *
 * 用途：Redis 故障、入队失败、worker 长期停止后，把漏掉的事件捞回来。
 *
 * 用法：
 *   node scripts/rescan-events.mjs                    # 实际入队
 *   $env:DRY_RUN=1; node scripts/rescan-events.mjs    # 只统计，不入队
 *
 * 环境变量：
 *   STALE_MINUTES  超过多少分钟才算「漏了」   默认 5
 *   LIMIT          单次最多处理多少条         默认 5000
 *   BATCH          每个 job 带几条            默认 50（接口上限）
 *   REDIS_HOST     Redis 地址                 默认 127.0.0.1
 *   REDIS_PORT     Redis 端口                 默认 6379
 *   CONTAINER      PG 容器名                  默认 argus-postgres-1
 *   DB             数据库名                   默认 argus
 *   DRY_RUN        =1 时只统计不入队
 *
 * ── 它不做什么（边界）────────────────────────────────────────────────────
 *   · 不处理 DLQ（那是「处理失败」，另一条链路）
 *   · 不删数据、不改 processed_at
 *   · 不保证顺序（worker 会按自己的节奏消费）
 *
 * ── 为什么可以随便重复跑 ─────────────────────────────────────────────────
 *   worker 的 claimMany 是 `UPDATE ... WHERE processed_at IS NULL`，
 *   已经处理过的事件抢不到，会直接被跳过。补扫跑一百次也不会重复计数。
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';

const REDIS_HOST = process.env.REDIS_HOST ?? '127.0.0.1';
const REDIS_PORT = Number(process.env.REDIS_PORT ?? 6379);
const CONTAINER = process.env.CONTAINER ?? 'argus-postgres-1';
const DB = process.env.DB ?? 'argus';
const STALE_MINUTES = Number(process.env.STALE_MINUTES ?? 5);
const LIMIT = Number(process.env.LIMIT ?? 5000);
const BATCH = Math.min(Math.max(1, Number(process.env.BATCH ?? 50)), 50);
const DRY_RUN = process.env.DRY_RUN === '1';

const QUEUE_PREFIX = 'error-events';
const JOB_NAME = 'error-event';

/** 查一次 PG，返回解析好的 JSON 数组 */
function queryJson(sql) {
  const out = execFileSync(
    'docker',
    ['exec', CONTAINER, 'psql', '-U', 'argus', '-d', DB, '-t', '-A', '-c', sql],
    // maxBuffer 要给足：LIMIT=5000 时 JSON 文本可能有几百 KB
    { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 },
  ).trim();
  return out === '' ? [] : JSON.parse(out);
}

// ── ① 找出漏掉的事件 ────────────────────────────────────────────────────
// timestamp 格式化成 ISO：worker 会把这个字符串直接传给 SQL 的 `::timestamptz`
const sql = `
SELECT coalesce(json_agg(row_to_json(t)), '[]'::json)::text
FROM (
  SELECT
    project_id,
    event_id,
    to_char("timestamp" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ts
  FROM error_events
  WHERE processed_at IS NULL
    AND received_at < now() - interval '${STALE_MINUTES} minutes'
  ORDER BY received_at
  LIMIT ${LIMIT}
) t;
`;

console.log(`补扫判据：processed_at IS NULL 且 received_at < now() - ${STALE_MINUTES} 分钟`);
console.log(`单次上限：${LIMIT} 条，每 job ${BATCH} 条${DRY_RUN ? '（DRY RUN，只统计不入队）' : ''}\n`);

const rows = queryJson(sql);

if (rows.length === 0) {
  console.log('没有需要补扫的事件 ✅');
  process.exit(0);
}

// ── ② 按项目分组 ────────────────────────────────────────────────────────
const byProject = new Map();
for (const r of rows) {
  if (!byProject.has(r.project_id)) byProject.set(r.project_id, []);
  byProject.get(r.project_id).push({ eventId: r.event_id, timestamp: r.ts });
}

const sorted = [...byProject.entries()].sort((a, b) => b[1].length - a[1].length);
console.log(`找到 ${rows.length} 条待补扫，分布在 ${byProject.size} 个项目：`);
for (const [pid, evs] of sorted.slice(0, 10)) {
  console.log(`  ${pid}  ${evs.length} 条`);
}
if (sorted.length > 10) console.log(`  ... 还有 ${sorted.length - 10} 个项目`);
console.log('');

if (DRY_RUN) {
  console.log('DRY RUN 结束，未做任何修改。');
  process.exit(0);
}

// ── ③ 入队 ──────────────────────────────────────────────────────────────
const connection = new IORedis({
  host: REDIS_HOST,
  port: REDIS_PORT,
  // BullMQ 要求：阻塞连接不能有 per-request 重试上限
  maxRetriesPerRequest: null,
});

let jobs = 0;
let events = 0;

try {
  for (const [projectId, list] of sorted) {
    const queueName = `${QUEUE_PREFIX}-${projectId}`;
    const queue = new Queue(queueName, { connection });

    for (let i = 0; i < list.length; i += BATCH) {
      const chunk = list.slice(i, i + BATCH);
      await queue.add(
        JOB_NAME,
        { events: chunk },
        {
          // ⚠️ jobId 必须每次不同。
          // 正常入队用的是 toJobId(events[0].eventId)，如果补扫复用同一个 id，
          // BullMQ 会静默去重（不报错也不写入），补扫看起来成功了其实什么都没做。
          // 用随机 id 保证一定入队；重复入队由 worker 的 claim 幂等兜住。
          jobId: `rescan-${randomUUID()}`,
          attempts: 3,
          backoff: { type: 'exponential', delay: 1000 },
          removeOnComplete: { age: 3600, count: 5000 },
          removeOnFail: true,
        },
      );
      jobs++;
      events += chunk.length;
    }

    console.log(`  已入队 ${queueName}：${Math.ceil(list.length / BATCH)} 个 job（${list.length} 条事件）`);
    await queue.close();
  }
} finally {
  await connection.quit();
}

console.log(`\n==== 补扫完成 ====`);
console.log(`入队 ${jobs} 个 job，覆盖 ${events} 条事件`);
console.log(`\n等 30 秒后检查积压是否下降：`);
console.log(
  `  docker exec ${CONTAINER} psql -U argus -d ${DB} -c "SELECT count(*) FROM error_events WHERE processed_at IS NULL"`,
);
