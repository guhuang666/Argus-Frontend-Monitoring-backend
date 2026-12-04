import { Logger } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import type { WorkerMetricsService } from '../metrics/worker-metrics.service';
import type { PrismaService } from '../prisma/prisma.service';
import { DLQ_JOB_OPTIONS, ERROR_EVENT_JOB, type ErrorEventJobData } from '../queue/queue.constants';
import { ErrorEventProcessor } from './error-event.processor';
import type { Frame } from './fingerprint';
import type { SourcemapLookupService } from './sourcemap-lookup.service';
import { symbolicateFrames } from './symbolicate';

/**
 * 三处核心逻辑，离线验证：
 *   ① 幂等闸门 —— 只有把 processed_at 从 NULL 抢成 now() 的那一次才继续
 *   ② 归并（W4）—— 算指纹 → upsert error_groups → 回填 group_id，
 *      且**必须和声明在同一个事务里**（放事务外会让重试被自己的闸门挡住）
 *   ③ 重试耗尽 → 转 DLQ（还有次数时只 warn，不能误判成终结）
 * 这三处判断错了都不会报错，只会静默丢数据、重复处理或归并漂移，
 * 所以必须有测试盯着。
 *
 * 两个 jest.mock 的原因同 error-events.service.spec.ts：
 *   · generated/prisma/client.ts 的 `./x.js` 指向 .ts 源文件，jest 解析不了
 *   · @nestjs/bullmq v12 是纯 ESM，jest 用 CJS 加载不了
 * 装饰器在手动 new 出来的实例上不起作用，替换成空实现即可。
 * 注：processor 里 `import type { Prisma }` 是纯类型导入，编译期被擦除，
 * 所以上面的 jest.mock 不会因为它而失效。
 */
jest.mock('@nestjs/bullmq', () => ({
  Processor: () => () => undefined,
  InjectQueue: () => () => undefined,
  OnWorkerEvent: () => () => undefined,
  WorkerHost: class WorkerHost {},
}));

jest.mock('../../generated/prisma/client', () => ({
  PrismaClient: class PrismaClient {},
  Prisma: {
    // 只实现 processor 真正用到的两个运行时工具（其余都是类型）：
    //   · sql  —— tagged template，把字符串片段和值合成一个带 text 的对象
    //   · join —— 把一组片段用逗号连起来（IN 列表和 VALUES 行都靠它）
    // 它们不产出合法 SQL，也不需要 —— 测试只要"调用不崩、值能取出来"。
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
      text: strings.reduce(
        (acc, chunk, i) => acc + chunk + (i < values.length ? String(values[i]) : ''),
        '',
      ),
    }),
    join: (parts: Array<{ text: string }>) => ({
      text: parts.map((p) => p.text).join(', '),
    }),
  },
}));

/**
 * 把 tagged-template 的片段渲染成一段可读文本，供断言"写进去了什么"。
 *
 * 值里可能混着 `Prisma.sql`/`Prisma.join` 产出的 `{ text }` 片段（批量回填的
 * VALUES 行就是这种），所以要先摊平一层再看。
 */
function renderSql(strings: readonly string[], values: readonly unknown[]): string {
  const flat = values.map((v) =>
    typeof v === 'object' && v !== null && 'text' in v
      ? String((v as { text: unknown }).text)
      : String(v),
  );
  return strings.reduce(
    (acc, chunk, i) => acc + chunk + (i < flat.length ? flat[i] : ''),
    '',
  );
}

interface ClaimedEvent {
  event_id: string;
  mechanism: string;
  type: string;
  message: string;
  stack: string | null;
  timestamp: Date;
  /** M3：归并时用它找 Sourcemap；null = 没配版本，直接走 v1 */
  release: string | null;
  /** S0：多租户归属。upsert 的唯一键是三元组，少了它就会退化成全局归并 */
  project_id: string;
  /** M5：触发事件的用户（账号 ID 或匿名设备 ID）。null = 这条事件没带身份 */
  user_id: string | null;
}

const TEST_PROJECT = '11111111-1111-1111-1111-111111111111';

const CLAIMED: ClaimedEvent = {
  event_id: 'evt-1',
  mechanism: 'onerror',
  type: 'TypeError',
  message: 'Cannot read properties of undefined (reading "id")',
  // 带 origin / 目录 / 构建 hash 的真实形状：归并要拿它算指纹
  stack:
    'TypeError: x\n    at renderSummary (http://127.0.0.1:8017/assets/index-a1b2c3.js:348:13)',
  timestamp: new Date('2026-01-01T00:00:00Z'),
  release: null,
  project_id: TEST_PROJECT,
  // 默认不带身份：绝大多数既有断言描述的是"没有用户维度"的路径
  user_id: null,
};

/** 假 Prisma：$transaction 直接把 tx 交给回调，$queryRaw 返回预置的声明结果 */
function fakePrisma(behavior: {
  claimed?: ClaimedEvent | null;
  existing?: { processedAt: Date | null } | null;
  /** upsert 后返回的 status，用来驱动 FR-4.8 的回归分支。默认 unresolved */
  groupStatus?: 'unresolved' | 'resolved' | 'ignored' | 'archived';
  /**
   * affectedUser.createMany 返回的 count。
   * 默认 1（模拟"这是一张新面孔"）；传 0 模拟"去重表已存在该用户"
   */
  affectedInserted?: number;
}) {
  const rows = behavior.claimed ? [behavior.claimed] : [];
  const calls: string[] = [];
  let upsertArgs: { where: unknown; create: Record<string, unknown> } | null =
    null;
  /** 回填那一步（一条批量 UPDATE）渲染出的 SQL 文本，供断言 group_id / frames */
  let backfillSql: string | null = null;
  let groupUpdateArgs: { data: Record<string, unknown> } | null = null;
  /** M5：affectedUser.createMany 的入参（去重表写入） */
  let affectedArgs: { data: Array<Record<string, unknown>> } | null = null;
  /**
   * errorGroup.update 的**全部**入参（按顺序）。
   * 和 groupUpdateArgs（只有最后一次）的区别：M5 之后 update 有两个调用方 ——
   * FR-4.8 的状态回归、以及 users_seen 的原子自增，需要能分别断言。
   */
  const groupUpdates: Array<{ data: Record<string, unknown> }> = [];
  /**
   * M5/B2：小时聚合 upsert 的全部入参。
   * 断言点有两类：① 桶值算得对不对（hour 必须是 UTC 整点）
   * ② 有没有用 increment —— 用读改写的话并发下事件数会丢，这正是 B2 要防的。
   */
  const statUpserts: Array<{
    where: Record<string, unknown>;
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  }> = [];

  return {
    calls,
    /** 归并时 errorGroup.upsert 的入参，供断言 where / create 用 */
    get upsertArgs() {
      return upsertArgs;
    },
    /** 回填 SQL 的文本形态；null = 还没走到回填那一步 */
    get backfillSql() {
      return backfillSql;
    },
    /** 状态回归时 errorGroup.update 的入参（只有 resolved 才有） */
    get groupUpdateArgs() {
      return groupUpdateArgs;
    },
    /** errorGroup.update 的全部入参，用来区分"状态回归"和"users_seen 自增" */
    get groupUpdates() {
      return groupUpdates;
    },
    /** 去重表写入的入参 */
    get affectedArgs() {
      return affectedArgs;
    },
    /** 小时聚合 upsert 的全部入参（M5/B2） */
    get statUpserts() {
      return statUpserts;
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      calls.push('tx:begin');
      return fn({
        $queryRaw: async () => {
          calls.push('tx:claim');
          return rows;
        },
        // W4 归并：这两步必须发生在 tx 里（放事务外会让重试被自己的闸门挡住）
        errorGroup: {
          upsert: async (args: unknown) => {
            calls.push('tx:upsertGroup');
            upsertArgs = args as {
              where: unknown;
              create: Record<string, unknown>;
            };
            // timesSeen 返回 2n：模拟"这是第二次发生"，顺便验证 bigint 拼进日志不报错
            return {
              id: 'group-1',
              timesSeen: 2n,
              status: behavior.groupStatus ?? 'unresolved',
            };
          },
          // FR-4.8：只有 status 已经是 resolved 时才会走这一步
          // M5：users_seen 的原子自增也走这里，所以两个调用方都要记下来
          update: async (args: unknown) => {
            calls.push('tx:regressGroup');
            groupUpdateArgs = args as { data: Record<string, unknown> };
            groupUpdates.push(groupUpdateArgs);
            return {};
          },
        },
        // M5 用户维度：影响用户去重表。
        // 真实实现是 INSERT ... ON CONFLICT DO NOTHING，返回的 count 是"真的插了几行"
        affectedUser: {
          createMany: async (args: unknown) => {
            calls.push('tx:affectedUser');
            affectedArgs = args as { data: Array<Record<string, unknown>> };
            return { count: behavior.affectedInserted ?? 1 };
          },
        },
        // M5/B2 小时聚合。真实实现是 INSERT ... ON CONFLICT DO UPDATE
        issueStatHourly: {
          upsert: async (args: unknown) => {
            calls.push('tx:upsertStat');
            statUpserts.push(
              args as {
                where: Record<string, unknown>;
                create: Record<string, unknown>;
                update: Record<string, unknown>;
              },
            );
            return {};
          },
        },
        // 回填是一条批量 UPDATE（FROM VALUES），不是逐条 errorEvent.update。
        // 断言方式：把渲染后的 SQL 存下来，检查里面有没有预期的值。
        $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
          calls.push('tx:updateEvent');
          backfillSql = renderSql(strings, values);
          return 0;
        },
      });
    },
    errorEvent: {
      findUnique: async () => {
        calls.push('db:findUnique');
        return behavior.existing ?? null;
      },
    },
  };
}

/** 假 DLQ：记录 add 的入参，可选抛错 */
function fakeDlq(behavior: { add?: () => Promise<unknown> } = {}) {
  const added: Array<{
    name: string;
    data: Record<string, unknown>;
    opts: Record<string, unknown>;
  }> = [];
  return {
    added,
    add: async (
      name: string,
      data: Record<string, unknown>,
      opts: Record<string, unknown>,
    ) => {
      if (behavior.add) return behavior.add();
      added.push({ name, data, opts });
      return { id: opts.jobId };
    },
  };
}

/**
 * 默认的符号化服务：永远"找不到 map"。
 *
 * 本文件里绝大多数断言描述的是 **v1 路径**（压缩位置指纹），
 * 让默认实现全部降级，等价于"这个 release 没上传 Sourcemap"。
 */
const DEGRADED_LOOKUP = {
  symbolicate: (
    _db: unknown,
    _projectId: string,
    _release: string | null,
    frames: Frame[],
  ) => Promise.resolve(symbolicateFrames(frames, () => null)),
} as unknown as SourcemapLookupService;

/**
 * 假的符号化服务：release 有值时所有帧都还原成功，release 为 null 时降级。
 *
 * 必须镜像真实服务的前置判断（SourcemapLookupService 在 release === null 时
 * 直接返回全降级结果），否则"没版本 → 不走 v2"这条测试等于没测。
 */
function fullyResolvedLookup(): SourcemapLookupService {
  return {
    symbolicate: (
      _db: unknown,
      _projectId: string,
      release: string | null,
      frames: Frame[],
    ) => {
      if (release === null) {
        return Promise.resolve(symbolicateFrames(frames, () => null));
      }
      return Promise.resolve({
        frames: frames.map((frame) => ({
          ...frame,
          artifactPath: '/assets/index.js',
          resolved: true,
          source: 'src/pages/OrderList.tsx',
          sourceLine: 87,
          sourceCol: 12,
          name: 'OrderList',
          context: null,
        })),
        resolvedCount: frames.length,
        withFileCount: frames.length,
        allResolved: frames.length > 0,
      });
    },
  } as unknown as SourcemapLookupService;
}

function build(
  prisma: ReturnType<typeof fakePrisma>,
  dlq: ReturnType<typeof fakeDlq>,
  lookup: SourcemapLookupService = DEGRADED_LOOKUP,
  metrics: { recordDlq: (projectId: string) => void; recordAttempt: (r: string) => void } = {
    recordDlq: () => undefined,
    recordAttempt: () => undefined,
  },
) {
  return new ErrorEventProcessor(
    prisma as unknown as PrismaService,
    dlq as unknown as Queue,
    lookup,
    metrics as unknown as WorkerMetricsService,
  );
}

/**
 * 只造出被测代码真正用到的字段，其余强转。
 *
 * 载荷形状必须和 `ErrorEventJobData` 对齐：`events` 里每条都带
 * (eventId, timestamp)。timestamp 复用 CLAIMED 的那个时刻 ——
 * 它既是主键的一半，又是分区键，claimMany 拿它和 event_id 一起定位。
 */
function jobLike(overrides: {
  attemptsMade?: number;
  attempts?: number;
  eventId?: string;
  timestamp?: string;
}): Job<ErrorEventJobData> {
  return {
    id: 'evt-1',
    data: {
      events: [
        {
          eventId: overrides.eventId ?? 'evt-1',
          timestamp: overrides.timestamp ?? CLAIMED.timestamp.toISOString(),
        },
      ],
    },
    attemptsMade: overrides.attemptsMade ?? 1,
    opts: { attempts: overrides.attempts ?? 3 },
    // DLQ 指标要按项目分，项目 id 从队列名反解（processor 里的 projectIdOf）
    queueName: `error-events-${TEST_PROJECT}`,
  } as unknown as Job<ErrorEventJobData>;
}

describe('ErrorEventProcessor', () => {
  let logged: string[];

  beforeEach(() => {
    logged = [];
    for (const level of ['log', 'debug', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((msg: unknown) => void logged.push(String(msg)));
    }
  });

  afterEach(() => jest.restoreAllMocks());

  describe('process：幂等闸门', () => {
    it('抢到声明 → 打印消费日志', async () => {
      const prisma = fakePrisma({ claimed: CLAIMED });
      const dlq = fakeDlq();

      await build(prisma, dlq).handle(jobLike({}));

      expect(prisma.calls).toContain('tx:claim');
      // 批量之后日志是「一条汇总」而不是逐条事件，不再带 event_id ——
      // 所以只断言条数（1/1），它等价于"这一批确实被消费了"
      expect(logged.some((l) => l.includes('已消费 1/1 条'))).toBe(true);
      // 声明成功不该去查"为什么没抢到"（少一次查询）
      expect(prisma.calls).not.toContain('db:findUnique');
    });

    it('抢到声明后在**同一个事务内**归并并回填 group_id（W4）', async () => {
      const prisma = fakePrisma({ claimed: CLAIMED });
      const dlq = fakeDlq();

      await build(prisma, dlq).handle(jobLike({}));

      // 顺序即证明：归并三步都发生在 tx:begin 之后，没有被挪到事务外
      expect(prisma.calls).toEqual([
        'tx:begin',
        'tx:claim',
        'tx:upsertGroup',
        'tx:upsertStat',
        'tx:updateEvent',
      ]);

      // upsert 的 where 用三元组唯一约束（S0 起带 project_id）
      expect(prisma.upsertArgs?.where).toMatchObject({
        projectId_groupingVersion_fingerprint: {
          projectId: TEST_PROJECT,
          groupingVersion: 'v1-raw',
          fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      });

      // 首次创建：计数从 1 开始，首末时间都取自事件时间
      expect(prisma.upsertArgs?.create).toMatchObject({
        projectId: TEST_PROJECT,
        groupingVersion: 'v1-raw',
        title: expect.stringContaining('TypeError:'),
        culprit: 'index.js:renderSummary',
        timesSeen: 1,
      });

      // 回填 group_id，并把解析出的 frames 落库（一条批量 UPDATE 带 VALUES 行）
      expect(prisma.backfillSql).toContain('group-1');
      expect(prisma.backfillSql).toContain('stacktrace_frames');

      // 日志带上了分组数 / 时间桶，验收时不用查库。
      // （批量之后日志是汇总形态：groups=N 而不是单个 group id）
      const consumed = logged.find((l) => l.includes('已消费'));
      expect(consumed).toContain('groups=1');
      expect(consumed).toContain('times=2');
    });

    it('M3：能符号化时整条切到 v2 —— 版本、指纹输入、culprit 都换成源码', async () => {
      const claimed: ClaimedEvent = { ...CLAIMED, release: 'web@1.0.0' };
      const prisma = fakePrisma({ claimed });

      await build(prisma, fakeDlq(), fullyResolvedLookup()).handle(
        jobLike({}),
      );

      // 分组版本换成 v2（与 v1 并存，不覆盖历史问题）
      expect(prisma.upsertArgs?.where).toMatchObject({
        projectId_groupingVersion_fingerprint: {
          projectId: TEST_PROJECT,
          groupingVersion: 'v2-symbolicated',
          fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      });
      expect(prisma.upsertArgs?.create).toMatchObject({
        projectId: TEST_PROJECT,
        groupingVersion: 'v2-symbolicated',
        // culprit 用源码路径 + 源码行号 + 源码函数名，而不是 index.js:renderSummary
        culprit: 'src/pages/OrderList.tsx:87:OrderList',
      });

      // 落库的是符号化后的帧（带 source / sourceLine），不是压缩帧。
      // frames 是作为 VALUES 的参数拼进 SQL 的，所以在渲染文本里能直接找到。
      expect(prisma.backfillSql).toContain('src/pages/OrderList.tsx');
      expect(prisma.backfillSql).toContain('"resolved":true');
      expect(prisma.backfillSql).toContain('"sourceLine":87');

      // 日志里的 symbolicated 计数能直接看出符号化有没有生效
      expect(logged.some((l) => l.includes('symbolicated=1/1'))).toBe(true);
    });

    it('M3：没有 release 时不做符号化，仍然走 v1（与 M2 行为一致）', async () => {
      // CLAIMED.release = null；即使 lookup 能还原，也不该被调用出 v2 结果
      const prisma = fakePrisma({ claimed: CLAIMED });

      await build(prisma, fakeDlq(), fullyResolvedLookup()).handle(
        jobLike({}),
      );

      // lookup 收到 null release 时会返回 allResolved=false，所以仍是 v1
      expect(prisma.upsertArgs?.create).toMatchObject({
        groupingVersion: 'v1-raw',
      });
      // symbolicated=0/1：一条都没还原，等价于旧的 ver=v1 行为
      expect(logged.some((l) => l.includes('symbolicated=0/1'))).toBe(true);
    });

    it('已解决的问题又收到事件 → 回归未处理（FR-4.8）', async () => {
      const prisma = fakePrisma({ claimed: CLAIMED, groupStatus: 'resolved' });

      await build(prisma, fakeDlq()).handle(jobLike({}));

      // 归并之后多一次 errorGroup.update：把 status 拉回 unresolved 并清空 resolved_at
      expect(prisma.calls).toEqual([
        'tx:begin',
        'tx:claim',
        'tx:upsertGroup',
        'tx:regressGroup',
        'tx:upsertStat',
        'tx:updateEvent',
      ]);
      expect(prisma.groupUpdateArgs?.data).toMatchObject({
        status: 'unresolved',
        resolvedAt: null,
      });
      expect(logged.some((l) => l.includes('问题回归'))).toBe(true);
    });

    it('未解决的问题不触发回归写入（省掉一次写）', async () => {
      const prisma = fakePrisma({
        claimed: CLAIMED,
        groupStatus: 'unresolved',
      });

      await build(prisma, fakeDlq()).handle(jobLike({}));

      expect(prisma.calls).not.toContain('tx:regressGroup');
      expect(prisma.groupUpdateArgs).toBeNull();
    });

    it('没抢到闸门时绝不写库（不 upsert、不回填）', async () => {
      const prisma = fakePrisma({
        claimed: null,
        existing: { processedAt: new Date() },
      });

      await build(prisma, fakeDlq()).handle(jobLike({}));

      expect(prisma.calls).not.toContain('tx:upsertGroup');
      expect(prisma.calls).not.toContain('tx:upsertStat');
      expect(prisma.calls).not.toContain('tx:updateEvent');
      expect(prisma.upsertArgs).toBeNull();
    });

    it('没抢到且事件已处理过 → 只 debug 跳过，不报错', async () => {
      const prisma = fakePrisma({
        claimed: null,
        existing: { processedAt: new Date() },
      });
      const dlq = fakeDlq();

      await expect(
        build(prisma, dlq).handle(jobLike({})),
      ).resolves.toBeUndefined();

      expect(prisma.calls).toContain('db:findUnique');
      expect(logged.some((l) => l.includes('已处理过'))).toBe(true);
      expect(logged.some((l) => l.includes('事件不存在'))).toBe(false);
    });

    it('没抢到是因为事件不存在 → 明确 warn（job 指向了不存在的行）', async () => {
      const prisma = fakePrisma({ claimed: null, existing: null });

      await build(prisma, fakeDlq()).handle(jobLike({}));

      expect(logged.some((l) => l.includes('事件不存在'))).toBe(true);
    });

    it('声明用的查询放在事务里（W4 要往里加归并，必须同事务）', async () => {
      const prisma = fakePrisma({ claimed: CLAIMED });

      await build(prisma, fakeDlq()).handle(jobLike({}));

      expect(prisma.calls[0]).toBe('tx:begin');
    });
  });

  describe('用户维度（M5 / FR-4.4）', () => {
    it('事件带 user_id → 写去重表，并把 users_seen +1', async () => {
      const prisma = fakePrisma({ claimed: { ...CLAIMED, user_id: 'u_alice' } });

      await build(prisma, fakeDlq()).handle(jobLike({}));

      expect(prisma.calls).toContain('tx:affectedUser');
      expect(prisma.affectedArgs?.data[0]).toMatchObject({
        projectId: TEST_PROJECT,
        groupId: 'group-1',
        userKey: 'u_alice',
      });
      // 必须用原子 increment：读改写会在并发下互相覆盖
      const increment = prisma.groupUpdates.find((u) => 'usersSeen' in u.data);
      expect(increment?.data).toMatchObject({ usersSeen: { increment: 1 } });
    });

    it('事件没带 user_id → 完全不碰去重表（users_seen 保持 0）', async () => {
      const prisma = fakePrisma({ claimed: { ...CLAIMED, user_id: null } });

      await build(prisma, fakeDlq()).handle(jobLike({}));

      expect(prisma.calls).not.toContain('tx:affectedUser');
      expect(prisma.groupUpdates.some((u) => 'usersSeen' in u.data)).toBe(false);
    });

    it('去重表命中（count=0）→ 不重复累加 users_seen', async () => {
      const prisma = fakePrisma({
        claimed: { ...CLAIMED, user_id: 'u_alice' },
        affectedInserted: 0,
      });

      await expect(
        build(prisma, fakeDlq()).handle(jobLike({})),
      ).resolves.toBeUndefined();

      // 写了但没插进去 = 这个用户以前来过，不算新面孔
      expect(prisma.calls).toContain('tx:affectedUser');
      expect(prisma.groupUpdates.some((u) => 'usersSeen' in u.data)).toBe(false);
    });

  });

  describe('小时聚合（M5 / B2）', () => {
    it('每次归并都 upsert 一个小时候，eventCount 用 increment', async () => {
      const prisma = fakePrisma({ claimed: CLAIMED });

      await build(prisma, fakeDlq()).handle(jobLike({}));

      expect(prisma.calls).toContain('tx:upsertStat');
      expect(prisma.statUpserts).toHaveLength(1);

      const [stat] = prisma.statUpserts;
      // 必须用 increment：读改写会在并发下丢计数（B2 的核心风险）
      expect(stat.update).toMatchObject({ eventCount: { increment: 1 } });
      // create 分支从 1 开始，而不是 0
      expect(stat.create).toMatchObject({ eventCount: 1 });
      expect(stat.where).toMatchObject({
        projectId_groupId_hour: {
          projectId: TEST_PROJECT,
          groupId: 'group-1',
        },
      });
    });

    it('桶值截断到 UTC 整点（不是把原始时间塞进去）', async () => {
      const prisma = fakePrisma({
        claimed: {
          ...CLAIMED,
          timestamp: new Date('2026-01-01T13:37:41.512Z'),
        },
      });

      await build(prisma, fakeDlq()).handle(jobLike({}));

      const where = prisma.statUpserts[0].where as {
        projectId_groupId_hour: { hour: Date };
      };
      expect(where.projectId_groupId_hour.hour.toISOString()).toBe(
        '2026-01-01T13:00:00.000Z',
      );
    });

    it('没带 user_id 的事件照样记小时聚合（只是 userCount 不动）', async () => {
      const prisma = fakePrisma({ claimed: { ...CLAIMED, user_id: null } });

      await build(prisma, fakeDlq()).handle(jobLike({}));

      expect(prisma.statUpserts).toHaveLength(1);
      expect('userCount' in prisma.statUpserts[0].update).toBe(false);
    });

    it('聚合 upsert 发生在事务里、且在声明之后（回滚能一起撤销）', async () => {
      const prisma = fakePrisma({ claimed: CLAIMED });

      await build(prisma, fakeDlq()).handle(jobLike({}));

      const claimAt = prisma.calls.indexOf('tx:claim');
      const statAt = prisma.calls.indexOf('tx:upsertStat');
      expect(claimAt).toBeGreaterThanOrEqual(0);
      expect(statAt).toBeGreaterThan(claimAt);
    });
  });

  describe('onFailed：重试与 DLQ', () => {
    it('还有重试次数 → 只 warn，不转 DLQ', async () => {
      const dlq = fakeDlq();

      await build(fakePrisma({}), dlq).onFailed(
        jobLike({ attemptsMade: 1, attempts: 3 }),
        new Error('boom'),
      );

      expect(dlq.added).toEqual([]);
      expect(logged.some((l) => l.includes('第 1/3 次失败，将重试'))).toBe(
        true,
      );
    });

    it('重试耗尽（attemptsMade === attempts）→ 转入 DLQ', async () => {
      const dlq = fakeDlq();

      await build(fakePrisma({}), dlq).onFailed(
        jobLike({ attemptsMade: 3, attempts: 3 }),
        new Error('ECONNREFUSED'),
      );

      expect(dlq.added).toHaveLength(1);
      expect(dlq.added[0].name).toBe(ERROR_EVENT_JOB);
      expect(dlq.added[0].data).toMatchObject({
        eventId: 'evt-1',
        failedReason: 'ECONNREFUSED',
        attemptsMade: 3,
      });
      expect(typeof dlq.added[0].data.failedAt).toBe('string');
      expect(
        logged.some((l) => l.includes('已转入 DLQ') && l.includes('evt-1')),
      ).toBe(true);
    });

    it('转入 DLQ 成功 → 记一次 DLQ 指标，标签是队列名反解出的项目 id', async () => {
      const recorded: string[] = [];
      const metrics = {
        recordDlq: (projectId: string) => recorded.push(projectId),
        recordAttempt: () => undefined,
      };

      await build(fakePrisma({}), fakeDlq(), DEGRADED_LOOKUP, metrics).onFailed(
        jobLike({ attemptsMade: 3, attempts: 3 }),
        new Error('ECONNREFUSED'),
      );

      expect(recorded).toEqual([TEST_PROJECT]);
    });

    it('DLQ 写入失败 → 不记 DLQ 指标（记了就是在说假话）', async () => {
      const recorded: string[] = [];
      const metrics = {
        recordDlq: (projectId: string) => recorded.push(projectId),
        recordAttempt: () => undefined,
      };
      const dlq = fakeDlq({
        add: () => Promise.reject(new Error('redis down')),
      });

      await build(fakePrisma({}), dlq, DEGRADED_LOOKUP, metrics).onFailed(
        jobLike({ attemptsMade: 3, attempts: 3 }),
        new Error('boom'),
      );

      expect(recorded).toEqual([]);
    });

    it('DLQ 的 jobId 带时间戳：同一事件再次失败不会被去重吃掉', async () => {
      const dlq = fakeDlq();
      const processor = build(fakePrisma({}), dlq);

      await processor.onFailed(jobLike({ attemptsMade: 3 }), new Error('boom'));
      await processor.onFailed(
        jobLike({ attemptsMade: 3 }),
        new Error('boom again'),
      );

      expect(dlq.added).toHaveLength(2);
      const ids = dlq.added.map((entry) => entry.opts.jobId);
      expect(ids[0]).toContain('evt-1');
      expect(ids[0]).not.toBe(ids[1]);
      // DLQ 不自动清理（要留得住东西）
      expect(dlq.added[0].opts).toMatchObject(DLQ_JOB_OPTIONS);
    });

    it('拿不到 job 对象（反序列化失败）也不崩', async () => {
      const dlq = fakeDlq();

      await expect(
        build(fakePrisma({}), dlq).onFailed(undefined, new Error('bad json')),
      ).resolves.toBeUndefined();

      expect(dlq.added).toEqual([]);
      expect(logged.some((l) => l.includes('拿不到 job 详情'))).toBe(true);
    });

    it('DLQ 也写不进去时，用 error 级把失败现场留进日志', async () => {
      const dlq = fakeDlq({
        add: async () => {
          throw new Error('redis is down too');
        },
      });

      await expect(
        build(fakePrisma({}), dlq).onFailed(
          jobLike({ attemptsMade: 3 }),
          new Error('原始原因'),
        ),
      ).resolves.toBeUndefined();

      expect(
        logged.some(
          (l) => l.includes('转入 DLQ 失败') && l.includes('原始原因'),
        ),
      ).toBe(true);
    });

    it('缺省 attempts 时按 1 次算：第一次失败就是终结', async () => {
      const dlq = fakeDlq();
      const job = jobLike({ attemptsMade: 1 });
      job.opts.attempts = undefined;

      await build(fakePrisma({}), dlq).onFailed(job, new Error('boom'));

      expect(dlq.added).toHaveLength(1);
    });
  });


});
