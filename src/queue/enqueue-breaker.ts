import { Injectable, Logger } from '@nestjs/common';

type BreakerState = 'closed' | 'open' | 'half-open';

/**
 * 入队熔断器（Redis 故障降级）。
 *
 * ── 为什么需要它 ──────────────────────────────────────────────────────────
 * Redis 挂掉时 `queue.add()` 不会抛错（命令进 ioredis 的离线队列），
 * 上报请求会一直等到 TCP 超时才回来（本地实测 15 秒）。给入队加超时之后
 * 我们才能感知"失败"，进而熔断 —— 让后续请求快速降级，而不是每个都等一遍。
 *
 * ── 三个状态 ──────────────────────────────────────────────────────────────
 *   closed     正常放行
 *   open       直接跳过（不再尝试 Redis）
 *   half-open  冷却结束后放一个请求去试探，成功就回 closed
 *
 * ── 熔断期间会丢什么 ──────────────────────────────────────────────────────
 * 入队被跳过，但事件已经写进 PG（`processed_at IS NULL`），
 * 由补扫脚本（scripts/rescan-events.mjs）兜底。
 * **所以熔断必须配补扫，否则降级的代价就是主动丢数据。**
 *
 * ── 为什么状态放在进程内存里 ──────────────────────────────────────────────
 * 熔断是"本进程对下游健康状况的本地判断"，不需要跨实例一致：
 * 每个 api 实例各自判断 Redis 通不通，反而更真实。放进 Redis 就自相矛盾了
 * （要靠 Redis 判断 Redis 挂了）。
 */
@Injectable()
export class EnqueueBreaker {
  private readonly logger = new Logger(EnqueueBreaker.name);

  private state: BreakerState = 'closed';
  private failures = 0;
  private openedAt = 0;

  /** 连续失败多少次开闸 */
  private readonly threshold = 5;

  /** 开闸后多久尝试恢复（毫秒） */
  private readonly cooldownMs = 30_000;

  /**
   * 是否应该跳过本次入队。
   *
   * 带副作用：open 冷却结束后会自动转 half-open（放一个请求去试探）。
   * 调用方拿到 false 时就必须真的去试一次，否则 half-open 永远恢复不了。
   */
  shouldSkip(): boolean {
    if (this.state === 'open' && Date.now() - this.openedAt > this.cooldownMs) {
      this.state = 'half-open';
      this.logger.log('入队熔断器 → half-open，放行一个请求试探 Redis');
      return false;
    }
    return this.state === 'open';
  }

  recordSuccess(): void {
    if (this.state !== 'closed') {
      this.logger.log(`入队熔断器恢复 → closed（之前是 ${this.state}）`);
    }
    this.state = 'closed';
    this.failures = 0;
  }

  recordFailure(): void {
    this.failures++;
    // half-open 里失败一次就立刻回 open，不必再等凑够阈值
    if (this.state === 'half-open' || this.failures >= this.threshold) {
      this.state = 'open';
      this.openedAt = Date.now();
      this.logger.error(
        `入队熔断器 → open：连续 ${this.failures} 次入队失败，` +
          `${this.cooldownMs / 1000}s 内跳过入队（事件由补扫兜底）`,
      );
    }
  }

  /** 给 Gauge 用的数值：0=closed 1=half-open 2=open */
  code(): number {
    if (this.state === 'closed') return 0;
    return this.state === 'half-open' ? 1 : 2;
  }

  /** 给测试与诊断用的快照 */
  snapshot(): { state: BreakerState; failures: number; openedAt: number } {
    return {
      state: this.state,
      failures: this.failures,
      openedAt: this.openedAt,
    };
  }
}
