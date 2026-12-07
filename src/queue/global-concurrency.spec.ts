import { Semaphore } from './global-concurrency';

/** 让挂起的微任务和 then 回调都跑完，比手数 Promise.resolve() 可靠 */
const flush = (): Promise<void> =>
  new Promise<void>((resolve) => setImmediate(resolve));

describe('Semaphore', () => {
  it('不超过上限：第 limit+1 个 acquire 会被挡住', async () => {
    const sem = new Semaphore(2);
    await sem.acquire();
    await sem.acquire();
    expect(sem.inUse).toBe(2);
    expect(sem.pending).toBe(0);

    let thirdDone = false;
    void sem.acquire().then(() => {
      thirdDone = true;
    });

    await flush();
    expect(thirdDone).toBe(false);
    expect(sem.pending).toBe(1);

    sem.release();
    await flush();
    expect(thirdDone).toBe(true);
    // 名额是转交的，不是新增的 —— 总数不该超过 2
    expect(sem.inUse).toBe(2);
  });

  it('FIFO：先排队的先被唤醒', async () => {
    const sem = new Semaphore(1);
    await sem.acquire();

    const order: number[] = [];
    void sem.acquire().then(() => order.push(1));
    void sem.acquire().then(() => order.push(2));
    await flush();
    expect(order).toEqual([]);

    sem.release();
    await flush();
    expect(order).toEqual([1]);

    sem.release();
    await flush();
    expect(order).toEqual([1, 2]);
  });

  it('释放后名额回到 0，可以再次被拿到', async () => {
    const sem = new Semaphore(1);
    await sem.acquire();
    expect(sem.inUse).toBe(1);

    sem.release();
    expect(sem.inUse).toBe(0);

    await sem.acquire();
    expect(sem.inUse).toBe(1);
  });

  it('误用 release 不会把计数减成负数', () => {
    const sem = new Semaphore(1);
    sem.release();
    sem.release();
    expect(sem.inUse).toBe(0);
  });

  it('上限必须是正整数', () => {
    expect(() => new Semaphore(0)).toThrow();
    expect(() => new Semaphore(-1)).toThrow();
    expect(() => new Semaphore(1.5)).toThrow();
    expect(() => new Semaphore(Number.NaN)).toThrow();
  });

  it('并发压力下总量始终不超过上限', async () => {
    const sem = new Semaphore(3);
    let peak = 0;
    let running = 0;

    await Promise.all(
      Array.from({ length: 20 }, async () => {
        await sem.acquire();
        running += 1;
        peak = Math.max(peak, running);
        // 故意让每个任务各占一个 tick，制造真实的并发窗口
        await new Promise<void>((resolve) => setImmediate(resolve));
        running -= 1;
        sem.release();
      }),
    );

    expect(peak).toBeLessThanOrEqual(3);
    expect(sem.inUse).toBe(0);
    expect(sem.pending).toBe(0);
  });
});
