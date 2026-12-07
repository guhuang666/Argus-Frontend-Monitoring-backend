/**
 * 极简信号量：限制"同时有权限干活"的任务数。
 *
 * 只有 acquire / release —— 不给超时、不给优先级。调用方是 BullMQ 的处理器，
 * job 本身已有超时与重试，这里再叠一层超时只会让失败语义变模糊。
 *
 * ── 为什么不直接调小 Worker 的 concurrency ──────────────────────────────
 * 每个项目一个 Worker，concurrency 是"每项目"的名额，项目一多就没有天花板：
 * 100 个租户 × 2 = 200 并发。只有**跨项目**的全局名额才能压住总写入量。
 *
 * ── 为什么必须 await，不能同步自旋 ──────────────────────────────────────
 * 同步等待会卡住事件循环，让 BullMQ 的锁续期停摆，job 被判 stalled 后重复执行。
 * await 只是挂起这个 job，Worker 的定时器照常跑，锁继续续期。
 */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`Semaphore 上限必须是正整数，收到 ${String(limit)}`);
    }
  }

  /** 正在干活的（已拿到名额） */
  get inUse(): number {
    return this.active;
  }

  /** 在排队等名额的 */
  get pending(): number {
    return this.waiters.length;
  }

  /** 上限本身，只读 */
  get limitValue(): number {
    return this.limit;
  }

  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }

    // 名额满了：挂起等唤醒。FIFO，不会饿死。
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    // 唤醒时名额已经由 release 让出来了（release 先减再叫醒），这里接手
    this.active += 1;
  }

  release(): void {
    // 防御误用：没拿就还，不把计数减成负数
    if (this.active > 0) this.active -= 1;

    const next = this.waiters.shift();
    // 名额直接转交给下一个，不等它下次判断 —— 否则同一毫秒内多个
    // 完成事件会让名额空转一轮，实际并发低于上限
    if (next !== undefined) next();
  }
}
