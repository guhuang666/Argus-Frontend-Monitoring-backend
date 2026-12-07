# Argus 文档索引

> **Argus** 是一套自研的前端监控平台（Sentry 的精简版）：浏览器 SDK 采集 → 接入层削峰 → worker 指纹归并 → 看板定位问题。
>
> 代码分三个独立仓库：[backend](../) · [dashboard](https://github.com/guhuang666/Argus-Frontend-Monitoring-Dashboard/tree/master/) · [Argus-Util](https://github.com/guhuang666/Argus-Frontend-Monitoring-SDK-and-Cli/tree/main/)。
> 第一次来，先看 [backend README 的「端到端跑通」](../README.md#端到端跑通从注册账号到看板看到数据)。

---

## 按"我想做什么"找

| 我想…… | 看这里 | 类型 |
|---|---|---|
| **把服务跑起来** | [backend README §4 快速开始](../README.md#4-快速开始) | 上手 |
| **从注册账号到看板看到数据，走完整条链路** | [backend README「端到端跑通」](../README.md#端到端跑通从注册账号到看板看到数据) | 上手 |
| 在业务项目里接入 SDK | [Argus-Util README](https://github.com/guhuang666/Argus-Frontend-Monitoring-SDK-and-Cli/tree/main/README.md) | 接入 |
| 上传 sourcemap、让堆栈变可读 | 同上 §3，原理见[设计：Sourcemap 与符号化](./设计-Sourcemap与符号化.md) | 接入 + 原理 |
| **理解系统怎么拆的、一条错误怎么流动** | [设计：架构](./设计-架构.md) | 设计 |
| 看表结构、分区、索引为什么这么建 | [设计：数据模型](./设计-数据模型.md) | 设计 |
| 改看板前端 | [dashboard README](https://github.com/guhuang666/Argus-Frontend-Monitoring-Dashboard/tree/master/README.md) | 开发 |
| 查某个接口怎么调 | [backend README §7 API 一览](../README.md#7-api-一览) | 参考 |
| **知道接口能扛多少、瓶颈在哪** | [压测报告](./压测报告.md) | 实测 |
| 知道 Redis 挂了对上报有什么影响 | [演练报告：熔断降级对比实验](./演练报告-熔断降级对比实验.md) | 实测 |
| 知道 worker 追积压时 api 会慢多少 | [演练报告：Worker 积压对 API 上报的影响](./演练报告-Worker积压对API上报的影响.md) | 实测 |
| 排查线上问题 | [backend README §13 故障排查](../README.md#13-故障排查) | 排障 |
| 知道 SDK 有哪些已知缺陷 | [Argus-Util README「已知限制」](https://github.com/guhuang666/Argus-Frontend-Monitoring-SDK-and-Cli/tree/main/README.md#已知限制v030) | 参考 |

---

## 文档分三层

```
第一层 · 入口        README × 3
                    能跑起来，知道接下来去哪看

第二层 · 设计        设计-架构 / 设计-数据模型 / 设计-Sourcemap与符号化
                    为什么这么拆、这么建、这么算

第三层 · 实测        压测报告 / 熔断降级对比实验 / Worker 积压对 API 上报的影响
                    数字和证据：能扛多少、坏的时候什么样
```

**为什么要分三层**：入口文档回答"怎么用"，设计文档回答"为什么"，实测文档回答"到底行不行"。混在一起会让 README 变成几千字的大杂烩，谁都不想读。

---

## 全部文档

| 文件 | 一句话 |
|---|---|
| [设计-架构.md](./设计-架构.md) | 三仓库分工、数据流、进程边界、九条关键设计、已知薄弱处 |
| [设计-数据模型.md](./设计-数据模型.md) | 表清单、`error_events` 按天分区的理由、索引与三条硬约束 |
| [设计-Sourcemap与符号化.md](./设计-Sourcemap与符号化.md) | 压缩为什么毁掉堆栈、map 文件结构、`mappings` 怎么读、CLI 三条对齐规则 |
| [压测报告.md](./压测报告.md) | 单条/批量天花板、瓶颈在 JS 主线程、批量化收益、六条方法论 |
| [演练报告-熔断降级对比实验.md](./演练报告-熔断降级对比实验.md) | 入队熔断前后：失败请求 54 → 0，平均延迟 1593ms → 57ms |
| [演练报告-Worker积压对API上报的影响.md](./演练报告-Worker积压对API上报的影响.md) | worker 并发 16 vs 不限：平均延迟差 6.7 倍，且库越大差距越显著 |

---

## 写文档的三条约定

1. **结论先说**：每份文档开头用一段话说清"这份文档回答什么问题、结论是什么"
2. **数字必须带上下文**：环境、样本量、统计口径。只写数字不写口径，等于没写
3. **诚实记录失败和局限**：踩过的坑、没解决的问题、数据的偏差，比漂亮的结论更有价值
