import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Prisma, type ErrorEvent } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectQueueService } from '../queue/project-queue.service';
import {
  ERROR_EVENT_JOB,
  ERROR_EVENT_JOB_OPTIONS,
  toJobId,
} from '../queue/queue.constants';
import { EnqueueBreaker } from '../queue/enqueue-breaker';
import { SessionsService } from '../sessions/sessions.service';
import { MetricsService } from '../metrics/metrics.service';
import { IngestErrorDto } from './dto/ingest-error.dto';

/**
 * 入队超时（毫秒）。
 *
 * ── 为什么需要它 ─────────────────────────────────────────────────────────
 * Redis 挂掉时 `queue.add()` **不会抛错**（命令进 ioredis 的离线队列），
 * 而是一直等到 TCP 连接超时 —— 本地实测 15 秒。没有这个超时：
 *   · 上报请求被拖住 15 秒，客户端先超时
 *   · 熔断器看不到任何失败信号，永远打不开
 *
 * 正常入队 < 10ms，1 秒已经非常宽松；再大会让降级变迟钝。
 */
const ENQUEUE_TIMEOUT_MS = 1000;

export interface IngestResult {
  event_id: string;
  /** true 表示这条事件之前已收到过（靠 event_id 主键冲突去重） */
  duplicate: boolean;
}

/** 批量上报的响应。`accepted + duplicates === 请求里的 events.length` */
export interface BatchIngestResult {
  /** 真正插入的行数 */
  accepted: number;
  /** event_id 已存在而被跳过（`ON CONFLICT DO NOTHING`）的条数 */
  duplicates: number;
}

/**
 * `toRow` 的产出类型。这里只把 `timestamp` 收窄成确定的 `Date`，理由很实在：
 * 它既是主键的一半，又是分区键 —— 入库和入队必须用**同一个值**。
 * 如果两处各算一次 `new Date()`（SDK 没带 timestamp 时就是 now()），
 * 队列里的坐标就会对不上库里那一行，Worker 永远抢不到这条事件。
 */
type ErrorEventRow = Prisma.ErrorEventUncheckedCreateInput & {
  timestamp: Date;
};

@Injectable()
export class ErrorEventsService {
  private readonly logger = new Logger(ErrorEventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    // 不再是固定的一条队列：S7 起按项目分流（每个项目一条 error-events-<id>），
    // 这样某个项目的积压不会把别的项目堵在队尾
    private readonly queues: ProjectQueueService,
    // 会话写入（M5）。失败只 warn，绝不影响事件入库 —— 见 SessionsService 的注释
    private readonly sessions: SessionsService,
    // 指标（M6-7）。只在上报**成功入库**后 +1，属于"顺手记一笔"，不参与任何业务判断
    private readonly metrics: MetricsService,
    // 入队熔断器：Redis 故障时快速降级，别让每个上报都等一遍 TCP 超时
    private readonly breaker: EnqueueBreaker,
  ) {}

  /**
   * 把收到的异常事件**原样**打到控制台。
   *
   * 打的是 `payload` 本身（ValidationPipe 转出来的 DTO 实例），也就是
   * 「校验通过、准备落库」的那份数据 —— 和入库内容是同一来源，不做任何裁剪。
   * stack 全文、面包屑全部条目，一个字段都不省。
   *
   * 用 JSON.stringify(payload, null, 2) 而不是手写模板：
   *   ① 不会漏字段 —— 以后 SDK 加字段，这里自动就有
   *   ② 缩进格式，长对象也能读
   * 头部那行是 JSON 的总长度，用来判断这条 payload 有多大（stack 长时会到几 KB）。
   *
   * 注意：DTO 里没声明的字段已经被 ValidationPipe 的 whitelist 剥掉了，
   * 所以这里看不到"客户端多发的垃圾字段" —— 那属于被丢弃的数据，不是收到的数据。
   *
   * ── M6-6 起改成 debug ──────────────────────────────────────────────────
   * 这条日志一条几 KB、每条上报都打，属于**排查时**才需要的东西，不是日常流量记录。
   * 留在 info 会让"一条上报一行摘要"这条主日志被淹没，日志量也直接翻好几倍。
   * 默认 `LOG_LEVEL=info` 下它不输出；要抓原始 payload：
   *   LOG_LEVEL=debug npm run dev
   * 之后用 requestId 前缀把同一次请求的几行日志串起来（见 main.ts 的 LoggingModule）。
   */
  private logIncoming(payload: IngestErrorDto, requestId?: string): void {
    let pretty: string;
    try {
      pretty = JSON.stringify(payload, null, 2);
    } catch (err) {
      // DTO 是普通对象，正常不会走到这里；真循环引用了也不能让日志把请求搞挂
      this.logger.warn(`收到异常事件，但序列化失败: ${String(err)}`);
      return;
    }

    this.logger.debug(
      ['', `[${requestId ?? '-'}] 收到异常事件（JSON ${pretty.length} 字符）`, '---', pretty, '---'].join('\n'),
    );
  }

  /**
   * 写入一条异常事件。同一 event_id 重复上报不会产生第二条记录。
   *
   * 去重实现和 Mongoose 时代的区别（语义不变，写法变了）：
   *   旧写法是 findOneAndUpdate + upsert + includeResultMetadata，靠返回的
   *   updatedExisting 判断「这条是插进去的，还是本来就有的」。
   *   Prisma 的 upsert 不告诉你命中与否，所以改成 create + 捕获主键冲突：
   *   撞主键（P2002）就等于「之前已经收到过」，结果与旧实现一致，且只发一条 SQL。
   *
   * W3 起多了一步：**写库成功后**往归并队列投一条 job（见 enqueue）。
   * 顺序不能反 —— 先入队的话，Worker 可能比写库更快地拿到一个还查不到的主键。
   * 两步之间刻意不做跨系统事务（Redis 与 PG 之间没有可靠的两阶段提交，硬凑出来的
   * "事务"只会在其中一边挂着时留下更难查的状态）。代价是"入库成功但入队失败"，
   * 由补扫任务兜住。
   *
   * ── requestId（M6-6）──────────────────────────────────────────────────
   * 参数来自控制器从 `req.id` 取的请求 id（pino-http 生成或继承 x-request-id）。
   * 它的唯一用途是**跟着 job 进队列**，让 Worker 那行"已消费"日志能和
   * "这条上报来自哪次 HTTP 请求"对上 —— 跨进程排查一条事件时靠它串起来。
   * 允许为 undefined：老客户端没有它，日志里打 `-` 即可，不能因此报错。
   */
  async ingest(
    payload: IngestErrorDto,
    projectId: string,
    requestId?: string,
  ): Promise<IngestResult> {
    this.logIncoming(payload, requestId);

    // 入库与入队必须用**同一份** timestamp：它既是主键的一半，又是分区键。
    // 两处各算一次 `new Date()`（SDK 没带 timestamp 时就是 now()）会让队列里的
    // 坐标对不上库里那一行，Worker 就永远抢不到这条事件。
    const row = this.toRow(payload, projectId);

    try {
      await this.prisma.errorEvent.create({ data: row });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError) {
        // event_id 就是主键，所以撞唯一约束只可能是"这条事件重复上报"
        if (err.code === 'P2002') {
          this.logger.debug(`事件已存在，跳过: ${payload.event_id}`);
          return { event_id: payload.event_id, duplicate: true };
        }
        // P2000 是值超出列宽。DTO 已经限了每个字段的长度，这里兜住两边漂移的情况
        // （比如以后 schema 收窄、DTO 忘了同步），否则用户拿到的是 500 而不是 400
        if (err.code === 'P2000') {
          throw new BadRequestException('字段长度超出数据库限制');
        }
      }
      throw err;
    }

    // 指标（M6-7）：只有入库成功才 +1。重复上报在上面已经 return 了，
    // 所以这个数等于"真正收下了多少条"，而不是"被请求了多少次"
    this.metrics.recordIngest(projectId);

    // 会话写入（M5）：这条事件意味着"这个会话里出过错" → 错误率的分子。
    // 放在入库之后、入队之前：入库成功才说明事件是真的，
    // 而它不依赖队列，所以不必排到入队后面。失败只 warn，不影响本次上报。
    await this.sessions.touch({
      projectId,
      sessionId: payload.session_id,
      userKey: payload.user?.id ?? null,
      at: payload.timestamp ? new Date(payload.timestamp) : new Date(),
      hasError: true,
    });

    // 长度 1 也走批量路径：消费端只有 claimMany 一条代码路径，
    // 不必为"1 条"和"多条"各维护一套归并逻辑
    await this.enqueueMany(
      [{ eventId: row.eventId, timestamp: row.timestamp }],
      projectId,
      requestId,
    );

    return { event_id: payload.event_id, duplicate: false };
  }

  /**
   * 批量写入（`POST /api/v1/error/batch`）。与 `ingest()` 的差别只有"一次多条"，
   * 入库、会话、入队三件事的语义完全一致。
   *
   * ── 为什么同步落库，而不是"先回 202 再异步写" ─────────────────────────
   * 这是一次**刻意的一致性取舍**：先落库保证不丢，靠批量摊薄往返。
   * 若改成响应早于持久化，进程在两步之间崩溃就会静默丢数据，
   * 而丢的是错误事件 —— 监控系统丢证据是最不可接受的失败。
   * 代价是这条路径不满足 TC-02「上报热路径不访问数据库」的字面要求，
   * 与既有的单条路径同源，已在 docs/进度与决策.md 记录。
   *
   * ── 为什么用 createManyAndReturn 而不是 createMany ─────────────────────
   * `createMany` 只返回 count：能算出 duplicates，但**不知道哪几条是新的**，
   * 于是没法只给新事件入队（多投的 job 会被 worker 的 processed_at 闸门跳过，
   * 正确性不丢，但白写一遍 Redis）。`createManyAndReturn` 返回真正插入的行，
   * 一举解决：accepted = 返回行数，duplicates = 总数 - accepted。
   */
  async ingestBatch(
    events: IngestErrorDto[],
    projectId: string,
    requestId?: string,
  ): Promise<BatchIngestResult> {
    const rows = events.map((e) => this.toRow(e, projectId));

    const inserted = await this.prisma.errorEvent.createManyAndReturn({
      data: rows,
      // → ON CONFLICT DO NOTHING：撞 event_id 主键就跳过，不抛错
      skipDuplicates: true,
      // timestamp 也要取回来：它是分区键，入队时得一起带上（见 enqueueMany）。
      // 取 DB 里的真实值而不是 rows 里那份，避免"写进去的和带出去的不是同一个数"。
      select: { eventId: true, timestamp: true },
    });

    // 指标按"批"记一次（MVP）。注意这会低估事件数，见文档里的改进项
    this.metrics.recordIngest(projectId);

    await this.touchSessions(events, projectId);
    // inserted 里的每一行都带着 (eventId, timestamp) —— 正是 Worker 定位所需
    // 的完整坐标，不需要再回表或重新推算时间
    await this.enqueueMany(inserted, projectId, requestId);

    return { accepted: inserted.length, duplicates: rows.length - inserted.length };
  }

  /**
   * 会话写入：按 `session_id` 去重，一个会话只 touch 一次。
   *
   * 批量之后这一步更重要：SDK 的攒批窗口是 5 秒，同一会话里连续几条错误
   * 几乎必然落在同一批里 —— 不去重就是 N 次 UPSERT 打同一行 sessions，
   * 正是压测里花力气消除的那种单行行锁。
   *
   * 顺序写而不是 Promise.all：会话数通常远小于事件数，
   * 真出现 50 个不同会话时并发会打满 Prisma 连接池，得不偿失。
   */
  private async touchSessions(events: IngestErrorDto[], projectId: string): Promise<void> {
    const seen = new Map<string, IngestErrorDto>();
    for (const e of events) {
      const sid = e.session_id?.trim();
      if (sid && !seen.has(sid)) seen.set(sid, e);
    }

    for (const e of seen.values()) {
      await this.sessions.touch({
        projectId,
        sessionId: e.session_id,
        userKey: e.user?.id ?? null,
        at: e.timestamp ? new Date(e.timestamp) : new Date(),
        hasError: true,
      });
    }
  }

  /**
   * 投递归并任务：**一个 job 带整批事件坐标**，只占一次 Redis 往返。
   *
   * 单条上报传长度 1 的数组，批量上报传整批（最多 50）。两条路径共用这一个方法
   * —— 此前还有一个只收单个 id 的 `enqueue()`，它与 `enqueueMany([id])` 逐行
   * 等价（连 jobId 都是 `toJobId(events[0].eventId)`），留着只会让"改一处忘
   * 另一处"有机会发生，已合并。
   *
   * ── M7-T5 起为什么不投 N 个 job ────────────────────────────────────────
   * 投 N 个 job 只是让"入队"变快，消费端仍然逐条处理，而消费端每个事件要写
   * 4~5 条 SQL（其中 2 条打在同一行 error_groups）。真正省时间的是让消费端
   * 一次性拿到 N 条坐标 —— 归并时 times_seen 一次 += N。
   * 实测：逐条消费 ≈63 events/s → 批量 ≈688 events/s（见 bench/压测报告.md §14）。
   *
   * ── jobId 用第一个主键 ────────────────────────────────────────────────
   * BullMQ 在队列里已有同 jobId 的 job 时会**静默忽略**这次 add（不报错、也不新建，
   * 见 addStandardJob-9.js 的 handleDuplicatedJob），这是防重复入队的第一道闸。
   * 它是"静默"的：别指望靠 catch 判断有没有入队成功。
   * 批内主键全局唯一，所以取第一个就足够唯一；形状不合法的（纯数字 / 含冒号）
   * 由 toJobId 先映射成合法形状。
   *
   * ── 失败为什么只记日志、不往上抛 ────────────────────────────────────────
   * 事件已经落库了，真相保住了；入队失败只意味着"暂时没人处理它"，由补扫任务
   * 按 `processed_at IS NULL` 兜住。反过来若抛出去：SDK 收到非 2xx 会重试，
   * 而重试撞主键会被判成 duplicate、在 ingest() 的 duplicate 分支里直接返回 ——
   * 照样不会入队，还多绕一圈；批量模式下更糟：SDK **不重试**，整批 50 条直接丢。
   *
   * ── 只有新事件才入队 ───────────────────────────────────────────────────
   * duplicate 分支不入队：那条事件上一次已经入过队，真要是上次入队失败，
   * 补扫会按 processed_at IS NULL 把它捞回来。
   *
   * ── requestId 进 job.data ──────────────────────────────────────────────
   * job.data 里本来就只带坐标（见 queue.constants 的 ErrorEventRef），
   * requestId 是**唯一**的例外：它不是业务数据、不落库、只出现在日志里，
   * 但它是跨进程串联的唯一线索，丢了就再也补不回来（Worker 拿不到 HTTP 上下文）。
   * 值为 undefined 时按 BullMQ 的行为会被序列化丢掉，Worker 侧按"没有"处理。
   */
  private async enqueueMany(
    events: Array<{ eventId: string; timestamp: Date }>,
    projectId: string,
    requestId?: string,
  ): Promise<boolean> {
    if (events.length === 0) return true;

    // ① 熔断中：直接跳过，不碰 Redis。
    //    事件已经写进 PG（processed_at IS NULL），由补扫脚本兜底。
    //    代价是这一批不会进 ioredis 的离线队列 —— 熔断是"用自动补发换低延迟"的取舍。
    if (this.breaker.shouldSkip()) {
      this.metrics.recordEnqueueSkipped(projectId);
      this.metrics.setBreakerState(this.breaker.code());
      this.logger.warn(
        `入队熔断中，跳过 ${events.length} 条（事件已入库，等补扫兜底）: ` +
          `event_id=${events[0].eventId} project=${projectId} ` +
          `requestId=${requestId ?? '-'}`,
      );
      return false;
    }

    // ② 加超时：Redis 挂掉时 queue.add() 不会抛错（命令进 ioredis 的离线队列），
    //    会一直等到 TCP 超时（本地实测 15 秒）。没有这个超时，熔断器永远看不到失败。
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.queues.queueFor(projectId).add(
          ERROR_EVENT_JOB,
          {
            // Date → ISO 字符串：Redis 里只放可序列化的原始值。
            // 为什么不在这里顺手重算时间 —— timestamp 是分区键，
            // 它必须和库里那一行**完全相等**，否则 Worker 定位不到（见 ErrorEventRef）
            events: events.map((e) => ({
              eventId: e.eventId,
              timestamp: e.timestamp.toISOString(),
            })),
            requestId,
          },
          { ...ERROR_EVENT_JOB_OPTIONS, jobId: toJobId(events[0].eventId) },
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`入队超时 ${ENQUEUE_TIMEOUT_MS}ms`)),
            ENQUEUE_TIMEOUT_MS,
          );
        }),
      ]);

      this.breaker.recordSuccess();
      this.metrics.setBreakerState(this.breaker.code());
      return true;
    } catch (err) {
      this.breaker.recordFailure();
      this.metrics.recordEnqueueFailure(projectId);
      this.metrics.setBreakerState(this.breaker.code());
      // 日志里保留**首条** event_id：单条上报时它就是那条事件的花名册；
      // 批量时给出总数 + 一个可 grep 的代表，不需要把 50 个 id 全打出来。
      this.logger.error(
        `入队失败，${events.length} 条已入库但尚未归并（等补扫兜住）: ` +
          `event_id=${events[0].eventId}` +
          (events.length > 1 ? ` 等 ${events.length} 条` : '') +
          ` project=${projectId} requestId=${requestId ?? '-'} 原因=${String(err)}`,
      );
      return false;
    } finally {
      // 必须清：add() 很快成功时，这个 timer 还会挂满 ENQUEUE_TIMEOUT_MS 才释放
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * DTO → 入库行：原始字段保留，同时补一份 exception 结构，
   * 让「原始契约」和「后续归一化要用的结构」并存。
   *
   * 与 Mongoose 时代的区别：那时 sdk / exception.* 是嵌套对象，原样存进 Mongo 文档；
   * PG 里它们被拍平成列，所以这里要把嵌套展开，字段名换成 schema 里的 camelCase 列名。
   *
   * 缺值统一落 null 而不是 ''：列可空，"SDK 没发这个字段"和"发了个空串"是两件事，
   * 用空串兜底会把后者的信息也抹掉。
   */
  private toRow(payload: IngestErrorDto, projectId: string): ErrorEventRow {
    return {
      eventId: payload.event_id,
      // 所属项目：由控制器从上报公钥反查得到，客户端无从指定（TC-05）
      projectId,
      // DTO 的取值联合与 schema 的 Mechanism enum 一一对应（onerror / unhandledrejection / resource），
      // 所以这里直接赋，不需要转换或做映射表
      mechanism: payload.mechanism,
      type: payload.type,
      message: payload.message,
      stack: payload.stack ?? null,
      source: payload.source ?? null,
      timestamp: payload.timestamp ? new Date(payload.timestamp) : new Date(),
      url: payload.url ?? '',
      userAgent: payload.user_agent ?? '',
      // 用户维度（M5）：SDK 三档降级的最终结果 —— 账号 ID / 匿名设备 ID / null。
      // 这一列早就存在（error_events.user_id），只是以前没有上行链路，恒为 NULL。
      userId: payload.user?.id ?? null,
      // 会话（M5）：列早就存在，缺的一直是上行链路；真正写 sessions 表在 ingest 里
      sessionId: payload.session_id ?? null,
      sdkName: payload.sdk?.name ?? null,
      sdkVersion: payload.sdk?.version ?? null,
      // 版本与环境：M3 的 Sourcemap 按 release 找 map（FR-3.4）。
      // 这里漏了不会报任何错，只会让 error_events.release 恒为 NULL ——
      // 直到做「受控重算」时才发现历史数据全都无从匹配
      release: payload.release ?? null,
      environment: payload.environment ?? null,
      // exception.* 是给读取侧归一化/指纹用的同一份数据（原始契约在上面那几列）
      exceptionType: payload.type,
      exceptionValue: payload.message,
      exceptionMechanism: payload.mechanism,
      // raw 原样保留：归一化与指纹都在读取侧做，写入侧不做加工
      stacktraceRaw: payload.stack ?? null,
      // stacktraceFrames 有意不写：frames 由读取侧解析回填。现在写 null 是"没有 frames"，
      // 写 [] 是"解析过且为空"，两个都不是当前事实 —— 不写，列就是 SQL NULL。
      //
      // 面包屑原样落库：形状是 SDK 的事，读取侧（看板时间线 FR-8.6）再渲染。
      // 用展开而不是 `breadcrumbs: payload.breadcrumbs ?? null`：Json? 列不能直接写 null
      // （类型是 NullableJsonNullValueInput | InputJsonValue，且 Prisma.JsonNull 存的是
      // JSON 的 null、Prisma.DbNull 才是 SQL NULL）。字段整个不出现，语义最干净。
      ...(payload.breadcrumbs
        ? { breadcrumbs: payload.breadcrumbs as Prisma.InputJsonValue }
        : {}),
    };
  }

  /**
   * 分页查询异常事件，按事件时间倒序。
   *
   * 响应形状（字段统一 snake_case，与 SDK 上报契约、ingest 响应保持一致）：
   * {
   *   items: [{
   *     event_id, mechanism, type, message, stack, source,
   *     timestamp, received_at, url, user_agent,
   *     sdk_name, sdk_version,
   *     exception_type, exception_value, exception_mechanism,
   *     stacktrace_raw, stacktrace_frames,
   *     user_id, session_id, release, environment,
   *     tags, extra, breadcrumbs,
   *   }],
   *   total, page, pageSize,
   * }
   *
   * 两个刻意的选择：
   *   ① orderBy 用 timestamp 而不是 received_at —— 表上只有
   *      @@index([timestamp(sort: Desc)])，换字段就是全表 sort
   *   ② 列表与总数放进同一个 $transaction —— 同一事务快照，并发写入时不会
   *      出现"total=10 但翻到第 2 页是空的"这种自相矛盾
   *
   * 过渡接口：M4-S2 起 projectId 必填（来自查询参数，S4 后改由 JWT 决定）。
   * 另注：count() 在几十万行时是全表扫描，M2 之后趋势类查询改读预聚合表。
   */
  async listErrorEvents(projectId: string, page: number, pageSize: number) {
    const where = { projectId };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.errorEvent.findMany({
        where,
        orderBy: { timestamp: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.errorEvent.count({ where }),
    ]);

    return {
      items: rows.map((row) => this.toApiRow(row)),
      total,
      page,
      pageSize,
    };
  }

  /**
   * 数据库行 → 接口响应。
   *
   * 为什么不直接 return rows：Prisma 返回的是内部模型形状，以后给表加了仅供
   * 内部使用的列，它会自动出现在响应里。字段在这里显式列出 = 接口契约由这里定。
   *
   * 三处不用特殊处理：
   *   · Date 经 JSON.stringify 自动序列化成 ISO 8601 UTC 字符串（符合 SRS §8）
   *   · Json 列的 null 保持 null，不会被抹成缺字段
   *   · 本表没有 BigInt 列，不会踩 JSON.stringify 不支持 BigInt 的坑
   */
  private toApiRow(row: ErrorEvent) {
    return {
      event_id: row.eventId,
      mechanism: row.mechanism,
      type: row.type,
      message: row.message,
      stack: row.stack,
      source: row.source,
      timestamp: row.timestamp,
      received_at: row.receivedAt,
      url: row.url,
      user_agent: row.userAgent,
      sdk_name: row.sdkName,
      sdk_version: row.sdkVersion,
      exception_type: row.exceptionType,
      exception_value: row.exceptionValue,
      exception_mechanism: row.exceptionMechanism,
      stacktrace_raw: row.stacktraceRaw,
      stacktrace_frames: row.stacktraceFrames,
      user_id: row.userId,
      session_id: row.sessionId,
      release: row.release,
      environment: row.environment,
      tags: row.tags,
      extra: row.extra,
      breadcrumbs: row.breadcrumbs,
      /// 归并到的问题 ID，NULL = 尚未归并（M1 阶段恒为 NULL）。
      /// 看板拿它多显示一列，但**默认列表不做任何过滤** ——
      /// 一旦按 group_id IS NULL 过滤，Worker 归并得越成功、看板就越空。
      group_id: row.groupId,
      // processed_at 有意不暴露：它是 Worker 的幂等闸门（内部进度），
      // 不是给用户看的"已读"标记。暴露它等于让处理进度决定用户能看到什么。
    };
  }
}
