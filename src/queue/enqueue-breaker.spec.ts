import { Logger } from '@nestjs/common';
import { EnqueueBreaker } from './enqueue-breaker';

/**
 * 熔断器状态机测试。
 *
 * 时间用 mock 的 `Date.now()` 控制：冷却期是 30 秒，真等太慢，
 * 而且"到点自动转 half-open"这件事必须能确定地测到。
 */
describe('EnqueueBreaker', () => {
  let now: number;

  beforeEach(() => {
    now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    // 熔断器每次状态变化都会打日志，测试里屏掉
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('初始是 closed，正常放行', () => {
    const b = new EnqueueBreaker();
    expect(b.shouldSkip()).toBe(false);
    expect(b.code()).toBe(0);
  });

  it('连续失败 4 次还不到阈值，仍然放行', () => {
    const b = new EnqueueBreaker();
    for (let i = 0; i < 4; i++) b.recordFailure();
    expect(b.shouldSkip()).toBe(false);
    expect(b.code()).toBe(0);
  });

  it('第 5 次失败打开熔断，之后一律跳过', () => {
    const b = new EnqueueBreaker();
    for (let i = 0; i < 5; i++) b.recordFailure();
    expect(b.shouldSkip()).toBe(true);
    expect(b.code()).toBe(2);
  });

  it('成功会清零失败计数（偶发失败不该累计成熔断）', () => {
    const b = new EnqueueBreaker();
    for (let i = 0; i < 4; i++) b.recordFailure();
    b.recordSuccess();
    // 清零后再失败 4 次，还没到阈值
    for (let i = 0; i < 4; i++) b.recordFailure();
    expect(b.code()).toBe(0);
  });

  it('冷却期内一直跳过', () => {
    const b = new EnqueueBreaker();
    for (let i = 0; i < 5; i++) b.recordFailure();

    now += 29_000; // 还没到 30 秒
    expect(b.shouldSkip()).toBe(true);
  });

  it('冷却结束后转 half-open，放行一次去试探', () => {
    const b = new EnqueueBreaker();
    for (let i = 0; i < 5; i++) b.recordFailure();

    now += 31_000; // 超过 30 秒
    expect(b.shouldSkip()).toBe(false); // 放行
    expect(b.code()).toBe(1); // half-open
  });

  it('half-open 试探成功 → 回到 closed', () => {
    const b = new EnqueueBreaker();
    for (let i = 0; i < 5; i++) b.recordFailure();
    now += 31_000;
    b.shouldSkip(); // 转 half-open

    b.recordSuccess();
    expect(b.code()).toBe(0);
    expect(b.shouldSkip()).toBe(false);
  });

  it('half-open 试探失败 → 立刻回到 open（不等凑阈值）', () => {
    const b = new EnqueueBreaker();
    for (let i = 0; i < 5; i++) b.recordFailure();
    now += 31_000;
    b.shouldSkip(); // 转 half-open

    b.recordFailure();
    expect(b.code()).toBe(2);
    expect(b.shouldSkip()).toBe(true);
  });

  it('开放后再次失败会刷新 openedAt，重新计冷却期', () => {
    const b = new EnqueueBreaker();
    for (let i = 0; i < 5; i++) b.recordFailure();
    const firstOpenedAt = b.snapshot().openedAt;

    now += 31_000;
    b.shouldSkip(); // half-open
    b.recordFailure(); // 又 open 了

    expect(b.snapshot().openedAt).toBe(now);
    expect(b.snapshot().openedAt).toBeGreaterThan(firstOpenedAt);
  });

  it('snapshot 反映当前状态，方便诊断', () => {
    const b = new EnqueueBreaker();
    expect(b.snapshot()).toMatchObject({ state: 'closed', failures: 0 });

    b.recordFailure();
    expect(b.snapshot()).toMatchObject({ state: 'closed', failures: 1 });
  });
});
