# Argus 需求规划 v2.0

> **2026-11-04 重基线** · 适用对象：Argus 个人作品集项目
> **取代**：SRS v1.1 的 §10 里程碑、§12 验收、§13.1–13.2 压测与数据方案；§9.1/§9.2 中与本文件 §4.6/§10 冲突的条目；《Argus-M7-规划.md》全文。
> **保留**：SRS v1.1 §1–§8 的功能语义（指标与范围以本文件 §4.7 / §10 为准）。
> **下一步**：把本文件的决定回写为 SRS v2.0 全文；在完成之前，规划与验收以本文件为准。
> **边界**：这不是 SRS 全文重写 —— 功能语义仍引用 SRS v1.1 §5–§8；本文件重写的是范围、优先级、排期、验收与取舍。

---

## 0. 先读这一页

> **产品定义**：Argus（阿耳戈斯）是一个自研的类 Sentry 简化版前端监控平台 —— 浏览器 SDK 采集错误与 Web Vitals → 接入层削峰 → Worker 指纹归并 → 看板定位问题 → 告警推送。单机 Docker 部署，定位个人作品集：**不追求功能全，追求闭环完整、可压测、可讲述取舍**。

**怎么用这份文件**：排期看 §5；验收看 §6；对外表述看 §4.8；范围争议看 §4.5 / §9 / §10；现状证据看 §1 与附录 A。

### 0.1 五条结论

1. **M0–M6 是真闭环，质量高于一般作品集项目。** 按项目分队列、Redis + Lua 滑动窗口限流、`processed_at` 原子闸门、小时聚合 + 恒等式对账、告警静默、双 `/metrics`、Grafana provisioning —— 这些都有代码实证，可以直接讲。
2. **M7 完成了「可测 + 可部署」的一半**：backend CI、Dockerfile、compose（web 仍是手工镜像）、autocannon 压测与一份高质量的瓶颈报告已经有了；但 Fastify、envelope、根 README、公网演示、SDK 部署化都没做，而且**不建议再按原计划补**。
3. **旧 SRS 的五个前提已被现实推翻**：14 周排期、Fastify、5000 req/s、1000 万事件、公网演示。继续按旧清单打勾，只会得到「文档写完了、代码没做」的假象。
4. **项目当前真实位置**：一个能跑、能压、能讲的后端；一个功能齐全但无测试的看板；一个「能采集、但还不能部署」的 SDK。离「作品集可交付」约 **4 周 / 50 小时**，离「技术可信度补强」再加 **3 周 / 40 小时**。
5. **最大的取舍**：不做 Fastify、不做 ClickHouse、不做 1000 万数据集、不把公网部署当硬指标；把时间投到 **SDK 可部署 + 批量上报 + 压测对照 + 一键启动 + 根 README + 演示素材** 这六件能直接变成面试证据的事上。

### 0.2 三条硬规则

- **不再用「以后再说」关闭验收项。** 每项要么进 v1.0、要么进 v1.1，要么进「明确不做」并写理由。
- **任何对外表述必须有证据。** 没有代码、报告或截图支撑的数字，不写进 README，也不写进简历。
- **文档与代码冲突时，先改一边。** 不允许「SRS 写 Fastify、代码是 Express」这种状态继续存在。

### 0.3 两个发布列车

| 列车 | 目标日期 | 预算 | 定位 | 不达成的后果 |
| --- | --- | --- | --- | --- |
| **v1.0 · 作品集可交付** | 2026-11-30 | 4 周 / 约 50h | 任何人拿到三个仓库能一键跑起来、能演示、能讲清楚 | 不能对外称为「完成品」 |
| **v1.1 · 可信度补强** | 2026-12-21 | 3 周 / 约 40h | 补数据生命周期与一致性，产出一篇文章 | 可以停在 v1.0，不阻塞交付 |

> 假设投入为 **每周约 15 小时**（与 SRS 原始假设一致）。如果实际可用时间更少，按 §5.8 的削减顺序砍，不要压缩验收标准；如果能维持 10 月的投入强度，v1.0 可以提前到 11 月中旬，但本表按保守值排。

---

## 1. 现状基线（2026-11-04）

### 1.1 仓库与冻结版本

| 仓库 | 分支 | HEAD（2026-11-04） | 最近 tag | 工作区 | 远端 |
| --- | --- | --- | --- | --- | --- |
| `backend` | `master` | `466f808`（压测报告 + compose 配置） | `m6-final` = `e78004d`；`bench-v1` = `3bf3f62` | 干净，与 origin 同步 | `guhuang666/Argus-Frontend-Monitoring-backend` |
| `dashboard` | `master` | `87f72ec`（设置页 + API） | `m6-final` = `cc5fe2d`；`bench-v1` = `87f72ec` | 干净，与 origin 同步 | `guhuang666/Argus-Frontend-Monitoring-Dashboard` |
| `Argus-Util` | `main` | `85f17f0`（README） | `m6-final` = `8d64d87`；`bench-v1` = `85f17f0`；`v0.1.0` | 干净，与 origin 同步 | `guhuang666/Argus-Frontend-Monitoring-SDK-and-Cli` |

事实提醒：

- 三仓库是**独立 git 仓库**，没有上层 monorepo、没有 pnpm workspace；各自 `package-lock.json`。
- `m6-final` 是 annotated tag；取 commit 要用 `git rev-parse 'm6-final^{commit}'`。
- **`m7-final` 不存在，也不应该再创建**。v1.0 使用新的 tag 名（见 §5.9），避免与旧 M7 语义混淆。
- 后端 `HEAD` 已包含 2026-11-04 的压测报告；`bench-v1` tag 早于该报告，只代表「压测开始前的代码基线」。

### 1.2 已经跑通的闭环

```mermaid
flowchart LR
  Browser[Demo App + SDK] -->|POST /api/v1/error<br/>单条 / fetch keepalive| API[API 进程<br/>NestJS + Express]
  API -->|create + 幂等| PG[(PostgreSQL 16)]
  API -->|按项目入队| Redis[(Redis 7 / BullMQ)]
  Redis --> Worker[Worker 进程]
  Worker -->|指纹 v1/v2 + Sourcemap| PG
  Worker -->|小时聚合| PG
  Dashboard[React 看板] -->|JWT /api/v1| API
  Prometheus -->|/metrics :3000 / :9464| API
  Prometheus --> Worker
  Grafana --> Prometheus
```

**已经真实可演示的部分**：

- 浏览器 SDK 三通道采集：`onerror`、`unhandledrejection`、资源加载失败。
- 四类面包屑（点击 / 路由 / 请求 / 控制台，环形 50 条）、LCP / CLS / INP（含归因）、会话（30 分钟静默 / 跨天）、用户三档降级。
- 单条上报 → 入库 → 按项目队列 → 归并 → 问题列表 / 详情 → 源码帧 / 面包屑 / 原始事件。
- Sourcemap 上传（CLI）→ 按 `release + artifact_path` 匹配 → Worker 符号化 → 看板区分 v1 压缩帧与 v2 源码帧。
- 概览 PV / UV / 错误率、小时趋势、Top N；问题六维筛选与排序。
- Sourcemap 缺失时降级展示并标注「未符号化」。
- 告警规则 CRUD、条件评估、Webhook 推送、静默期、告警历史。
- 平台自监控：API 与 Worker 双 `/metrics`、Prometheus、Grafana provisioning。
- 全栈 compose（PostgreSQL / Redis / migrate / api / worker / web / Prometheus / Grafana）。
- 后端 CI：`prisma generate → build → unit → e2e`；16 个单测 spec、2 个 e2e spec。

### 1.3 实测数字（可引用的硬证据）

| 指标 | 实测值 | 条件 / 来源 |
| --- | ---: | --- |
| 单条上报吞吐 | **331.1 events/s** | 50 并发、api 2 核、30s × 3 轮取中位、B2 组 |
| 单条上报延迟 | p50 **142 ms** / p99 **241 ms** | 同上 |
| 主线程占用 | **96.2%** | 50 并发压测期间 `/proc/1/task/*/schedstat` |
| 单请求主线程成本 | **3.08 ms** | 96.2% ÷ 312.5 req/s |
| 主线程理论上限 | **≈ 325 req/s** | 1s ÷ 3.08ms，与实测 331 吻合到 2% |
| worker 消费速率 | **≈ 63 events/s** | C2 结束 22,772 条未归并，停压后约 360s 追平 |
| 加核对照 | 4 核吞吐**无提升** | 节流归零、CPU 只用 1.6–1.8/4 核 |
| SDK 体积 | **7,526 B gzip** | `dist/sdk/index.js` 23,383 B，2026-11-04 实测 |
| 看板单包 | **1,812,963 B**（旧产物） | `dist/assets/index-CsXmA8h-.js`，2026-10-24 构建，已过期 |
| 后端迁移 | 16 个 | `prisma/migrations` |
| 后端测试 | 16 个单测 spec + 2 个 e2e spec | `src/**/*.spec.ts`、`test/*.e2e-spec.ts` |
| 看板 / SDK 测试 | **0** | 两仓库均无测试文件 |
| CI 覆盖 | **仅 backend** | `.github/workflows/ci.yml` 一份 |

### 1.4 M7 完成度（按原 M7 规划的 T1–T10）

| 原任务 | 状态 | 证据 / 缺口 |
| --- | --- | --- |
| T1 冻结基线 | ✅ 完成 | 三仓库 `m6-final`，工作区干净 |
| T2 Fastify 迁移 | ❌ 未做，**建议取消** | `package.json` 只有 `@nestjs/platform-express` |
| T3 envelope 批量端点 | ❌ 未做 | 全仓无 `envelope`；只有单条 `POST /api/v1/error` |
| T4 autocannon 压测矩阵 | ◐ 部分 | R1 单条已完成并发扫描、A/B 隔离、四核对照、线程级归因；R2/R3 未做 |
| T5 压测报告 | ✅ 完成 | `backend/bench/压测报告.md`（483 行，2026-11-04） |
| T6 一键全栈 compose | ◐ 部分 | 后端 / 依赖 / 监控可起；`web` 仍引用手工镜像 `argus-dashboard`，干净机器不成立 |
| T7 根 README | ❌ 未做 | 根目录无 `README.md`；`backend/README.md` 仍是 Nest 模板，`dashboard/README.md` 仍是 Vite 模板 |
| T8 CI | ◐ 部分 | backend 完成；dashboard / SDK 未接入，无 size-limit |
| T9 材料 | ❌ 未做 | 无截图、无录屏、无文章 |
| T10 SDK 部署化 | ❌ 未做 | endpoint 硬编码 `localhost:3000`（`sdk/index.ts:235,238`） |

### 1.5 一句话判断

> **后端已经是一个可以讲 30 分钟的系统；SDK 和交付物还停在「能本地跑」的阶段。**
> 下一步不是继续加功能，而是把「可部署、可对照、可一键、可讲述」这四件事做完。

---

## 2. 旧规划为什么失效

| # | 失效点 | 事实 | 后果 |
| --- | --- | --- | --- |
| 1 | **时间盒失效** | SRS 计划 14 周走完 M0–M7；git 证据显示 M0–M6 的代码集中在 2026-10-05 ~ 10-26（约 3 周），M7 从 10-30 起约 1 周。14 周时间盒从未被真正执行，不能再拿它推导剩余工期 | 继续按旧周次排期，必然对不上现实 |
| 2 | **技术前提不成立** | Fastify 未采用；envelope 未实现；1000 万数据集没有；`worker_threads` 未使用；公网部署未开始 | 压测 R2/R3 无对照，SRS §13.1 矩阵跑不出来 |
| 3 | **指标不可达** | 原目标 5000 req/s @ 2 核；实测 331 events/s；主线程 3.08ms/req 已打满，加核无提升 | 对外宣称 5000 会被面试官一问就穿 |
| 4 | **范围与预算不匹配** | M1–M6 遗留 6 处 P0/P1 缺口 + M7 四件套 ≈ 89h；M7 预算只有 30h | 必须显式砍，而不是「都做一点」 |
| 5 | **顺序错了** | 原计划把压测/部署放最后；压测却先证明「同步单条写库」是天花板，反过来要求改架构 | 先修热路径，再做对照；否则报告只能解释旧系统 |
| 6 | **文档漂移** | SRS 写 pnpm / Fastify / envelope / 202；代码是 npm / Express / 单条 / 201；两个子 README 是模板 | 后续任何 agent 或合作者都会被误导 |

**教训**：规划文件必须包含「**证据**」和「**明确不做**」两栏。只写「要做」的清单，最终一定变成愿望清单。

---

## 3. 能力盘点（C1–C12）

> 状态：✅ 已交付且可演示；◐ 部分交付；❌ 未交付。

| # | 能力域 | 已有 | 关键缺口 | v2.0 处置 |
| --- | --- | --- | --- | --- |
| C1 | 浏览器 SDK | 错误三通道、4 类面包屑、LCP/CLS/INP、会话、用户、release/env | 批量、退场、采样、可配置 endpoint、init 幂等、IIFE、手动 API、FP/FCP/TTFB、白屏 | v1.0 补批量/退场/endpoint/幂等；v1.1 采样；其余不做 |
| C2 | 上报接入 | 单条 `POST /api/v1/error`、201、公钥鉴权、限流、幂等、CORS | 批量端点、202、1MB body、gzip、503 Retry-After、cluster | v1.0 补批量/202/1MB；其余不做 |
| C3 | 指纹归并与问题 | `grouping_version` v1/v2、`processed_at` 幂等、状态机、回归、`times_seen/users_seen`、小时聚合 | 受控重算、全新问题标记、手动合并、自定义规则 | v1.0 可选补全新问题标记；v1.1 重算（可选）；其余不做 |
| C4 | Sourcemap | 上传、按 `release + artifact_path` 匹配、符号化、v1/v2 展示、源码上下文 | `worker_threads`、GET 列表、过期 release 清理 | 保持；偏差记录 |
| C5 | 多租户与鉴权 | org / project / key、JWT、project scope guard、私钥哈希 | 角色鉴权、密钥轮换、配额 | 保持；不做 |
| C6 | 限流与隔离 | Redis + Lua 滑动窗口、按项目队列、429 + `Retry-After` | 分钟级配额、丢弃计数、月度配额 | 保持；不做 |
| C7 | 性能与会话 | LCP/CLS/INP、sessions、PV/UV/错误率 | FP/FCP/TTFB、性能事件的 release/env | 保持；偏差记录 |
| C8 | 告警 | 规则 CRUD、条件评估、Webhook、静默、告警历史 | 部分指标不支持 release/env 过滤 | 保持 |
| C9 | 看板 | 登录 / 项目 / 概览 / 问题 / 详情 / 异常 / 性能 / 设置 | Releases 页、用量页、密钥/采样设置、Sourcemap 记录、新问题标识、测试、分包 | v1.0 只补「全新问题」标识 + 构建验证；其余不做 |
| C10 | CLI | Sourcemap 上传、dry-run、幂等、并发 | `releases create` / `projects list` / `monitor stats` / `groups recompute` | 保持上传；重算若做再扩展 |
| C11 | 工程与交付 | Dockerfile、compose、backend CI、压测报告、2 个 e2e | 根 README、dashboard/SDK CI、size-limit、compose web 构建、公网、文章、截图/录屏 | **v1.0 主战场** |
| C12 | 数据生命周期 | 明细 / 小时聚合 / 会话 / 影响用户 | 30 天保留清理、分区、补扫/重驱动、1000 万数据集 | v1.1 补清理 + 补扫；不做分区/千万 |

### 3.1 必须先修的 8 个「诚信问题」

| # | 问题 | 证据 | 处置 |
| --- | --- | --- | --- |
| H-01 | SRS 写 Fastify，代码是 Express | `SRS §9.1` vs `package.json:37` | 改文档，取消 TC-04（D-101） |
| H-02 | SRS 写 5000 req/s，实测 331 events/s | `SRS §1.3 M2` vs `bench/压测报告.md` | 重基线（D-108） |
| H-03 | SRS 写 envelope + 202，代码是单条 + 201 | `SRS §5.2` vs `error-events.controller.ts:44` | v1.0 补批量端点（P2） |
| H-04 | SRS 写采样与退场通道，代码没有 | `grep sampleRate` 只命中响应映射；`sdk/index.ts:1322-1323` 自承未实现 | v1.0 补退场；v1.1 采样或删除字段（D-105/106） |
| H-05 | SRS 写受控重算，代码没有 | 全仓无 `recompute`；`processor.ts:203-241` 是「逐事件选 v1/v2」 | v1.1 选做，否则明确不做（D-106） |
| H-06 | SRS 写 pnpm 六包，实际是 npm + 三仓库 | `SRS §9.1` vs 三仓库结构 | 改文档（D-101） |
| H-07 | 根 README 缺失，两个子 README 是模板 | 根目录无 `README.md`；`backend/README.md` 为 Nest 模板 | v1.0 补（P5） |
| H-08 | `docker compose up` 在干净机器上起不来 web | `docker-compose.yml` 的 `web` 只有 `image: argus-dashboard`，无 `build` | v1.0 补 web 构建（P5.1） |

> 另有两处小问题：`sample_rate` 只在项目详情里回显、不参与任何逻辑；`@nestjs/mongoose` / `mongoose` 仍在依赖里但无源码使用。放进 P3 一起清。

---

## 4. 需求重排

> 优先级口径：**P0 = v1.0 必须**；**P1 = v1.1 应该**；**P2 = 选做**；**X = 明确不做**。SRS v1.1 里的 P0/P1/P2 标签不再直接沿用 —— 它是按「产品完整度」排的，本文件按「作品集交付价值 × 成本」重排。

### 4.1 v1.0 的完成定义（6 条）

1. **一键启动**：干净机器（或删掉本地镜像/卷的测试环境）执行 `docker compose up -d --build`，迁移 + seed + api + worker + web + 监控全部起来；用 README 里的账号能登录，看到项目与数据。
2. **SDK 可部署**：`initArgus({ serverUrl, key, release, environment })` 指向任意后端；demo app 不再依赖硬编码 `localhost`；错误在 10 秒内出现在看板。
3. **批量链路**：`POST /api/v1/envelope` 接受 ≤ 50 条 / ≤ 1MB，返回 `202 { accepted, duplicates }`；SDK 按批缓冲、`pagehide` 冲刷；单条端点保留兼容。
4. **对照数字**：同一台机器、同一 2 核配额、50 并发、3 轮 × 30s，R1（单条）vs R2（批量 50）的 `events/s` 提升 **≥ 3×**，`errors = 0`、`timeouts = 0`；报告写清方法与归因。
5. **CI**：backend（build + unit + e2e）保持绿；dashboard（`npm ci && npm run build`）绿；SDK（`typecheck + build + size-limit`）绿，gzip 门禁 ≤ 15 KB。
6. **可讲述**：根 README（项目介绍 / 架构图 / 一键启动 / SDK 三步接入 / CLI / 压测结论 / 明确未实现清单）；3–5 张截图 + 3 分钟录屏 + 演示脚本。

### 4.2 v1.1 的完成定义（4 条，按剩余时间选做）

1. **数据生命周期**：明细（`error_events`、`performance_metrics`）30 天清理任务；`sessions` 同步清理；保留 `error_groups`、`issue_stats_hourly`、`affected_users`。
2. **补扫/重驱动**：扫描 `processed_at IS NULL` 的已入库事件并重新入队；DLQ 可重驱动；有指标可观测。
3. **确定性采样**：SDK 按 `user_id → session_id → 匿名 ID` 哈希取模；同一用户判定稳定；界面标注「采样率 X%，估算值」。若不做，则从 API/设置中移除 `sample_rate`，不留死配置。
4. **二选一的深度项**：受控重算（dry-run + 幂等重算 + 前后对比）**或** 公网部署（VPS + HTTPS + 演示账号）。12 月 1 日拍板。

### 4.3 保留并调整验收的需求

| 需求组 | 原验收要点 | v2.0 调整 | 目标 |
| --- | --- | --- | --- |
| 错误三通道 / 面包屑 / Web Vitals / 会话 | 采集正确、失败静默 | 保持；补「批量 + 退场冲刷」 | v1.0 |
| Sourcemap 上传与符号化 | 源码帧、未符号化降级 | 保持；demo 先传 map 再制造错误 | 已完成 |
| 指纹归并与状态机 | 归并、次数、影响用户、回归 | 保持；补「全新问题」列表标识 | v1.0 |
| 多租户 / 限流 / 队列隔离 | 单项目洪峰不影响他项目 | 保持；不再承诺分钟级配额 | 已完成 |
| 告警 | 触发、静默、Webhook、历史 | 保持 | 已完成 |
| 看板 | 概览 / 问题 / 详情 / 性能 / 设置 | 保持；不做新页面 | 已完成 |
| CLI | Sourcemap 上传 | 保持；不做 releases/monitor | 已完成 |
| 自监控 | 双 /metrics + Grafana | 保持 | 已完成 |

### 4.4 降级或改口径的需求

| 需求 | 原口径 | v2.0 口径 | 理由 |
| --- | --- | --- | --- |
| 上报端点 | `POST /api/v1/envelope/:projectId` | `POST /api/v1/envelope`，项目由 `X-Argus-Key` 决定 | 与现有单条端点一致；TC-05 要求项目身份来自密钥，不是 URL |
| 批量响应 | 202 + 入队即返 | 202 + `createMany` + 入队后返回 | 不做 write-behind；见 D-102 |
| 单条端点 | 202 | 保持 201（兼容） | 已有 SDK 与 e2e 依赖；批量端点用 202 |
| 框架 | Fastify | Express | 压测已证明瓶颈在主线程；换框架 8h 收益低（D-101） |
| Sourcemap 解析 | `worker_threads` 池 | Worker 进程内同步解析 | 已经在 ingest 热路径之外；线程池不增加用户价值（D-103） |
| 退场通道 | `fetch(keepalive)` + `sendBeacon` + `?key=` | `fetch(keepalive)` + `pagehide` 冲刷 + 20 条 / 64KB | sendBeacon 不能设请求头，需改服务端与日志脱敏；收益不抵成本（D-105） |
| 保留策略 | 30 天 + 月度分区 | 30 天批量删除，不做分区 | 分区迁移风险高；当前数据量用「删除 + 索引」足够（D-106） |
| 吞吐目标 | 5000 req/s @ 2 核 | 以实测 331 events/s 为基线，批量后 ≥ 3× | 原目标与硬件/实现差 15×；对外只讲相对提升（D-108） |
| 聚合查询 | 1000 万事件 P95 ≤ 500ms | 不承诺千万级；只承诺「趋势/排行读 `issue_stats_hourly`」 | 无数据生成器、4GB Docker VM 不现实（D-104） |
| 公网演示 | 必须交付 | 条件交付：有 VPS/域名则做，否则本地 compose + 录屏 | 备案/成本/安全不确定；录屏同样能证明可运行（D-107） |
| SDK 全局函数 | 不得覆盖任何全局函数 | 不扩展原型；包裹必须透传、可还原、单次安装 | 面包屑需要包裹 fetch/XHR/console/history；原 TC-06 与功能自相矛盾（D-109） |

### 4.5 明确不做（Out of Scope，v1.0 / v1.1 都不承诺）

| 不做项 | 原编号 | 理由 |
| --- | --- | --- |
| Fastify 迁移与 R2 框架对照 | FR-2.3 / TC-04 | 瓶颈在主线程，不在框架；见 `backend/bench/压测报告.md` §7.8 |
| ClickHouse 迁移 | SRS §9.1 | 没有 1000 万数据与真实查询压力；引入只会增加部署复杂度 |
| 1000 万事件数据集 / P95 验收 | NFR-1.4 / §13.2 | 生成与存储成本高；改为「聚合表不扫明细」的代码约束 |
| 公网强制交付 / 备案 | G9 / §12.3 | 条件项；默认本地 compose + 录屏 |
| `<script>` 直引（IIFE 产物） | FR-1.1 | ESM 足够覆盖 React/Vue 接入；IIFE 要额外构建与全局命名空间 |
| `captureException` / `captureMessage` | FR-1.7 | 当前 demo 用真实错误；手动 API 不影响闭环 |
| FP / FCP / TTFB / 资源分段耗时 | FR-1.11 / 1.12 | 三项 Core Web Vitals 已足够讲故事 |
| 白屏检测 | FR-1.13 | 实现与判定阈值都容易争议 |
| `ignoreErrors` / `denyUrls` / `allowUrls` / `beforeSend` | FR-1.14 | 接入方可自行过滤；优先级低于批量和退场 |
| IndexedDB 离线补发 | FR-1.18 | 需要 schema、配额、清理策略；当前只做 1 次重试 |
| 请求体 gzip / brotli | FR-2.4 | 50 条 × 1.5KB ≈ 75KB，未到必须压缩的量级 |
| `cluster` 多进程 | FR-2.8 | 单机 2 核；worker 已独立进程；多副本留到未来 |
| 队列不可用 503 + `Retry-After` | FR-2.11 | 当前「先入库再入队」，入队失败可由补扫兜住；503 语义不适用 |
| 手动合并 / 自定义指纹规则 | FR-4.9 / 4.10 | 产品复杂度高，演示价值低 |
| 密钥轮换 / 角色权限 UI / 月度配额 | FR-5.5 / 5.6 / 6.5 | 单用户作品集不需要 |
| Releases 页 / 版本对比 / 用量页 | FR-8.12 / 8.13 | 设置页与问题筛选已覆盖核心演示 |
| 深色主题 / 虚拟滚动 | FR-8.16 / 8.17 | 分页已够用；主题不影响技术叙事 |
| Lighthouse / 看板测试 | §12.2 | 没有稳定 CI 环境；先保证 build 绿与可交互 |
| 月度分区 / 多地域 / SSO / 计费 | — | 明确超出个人作品集范围 |

### 4.6 技术约束（TC）修订

| 编号 | 原文（摘要） | v2.0 修订 | 状态 |
| --- | --- | --- | --- |
| TC-01 | 热路径不得使用 `class-validator` / `class-transformer` 全量校验 | 允许扁平 DTO 的 `class-validator` 校验；禁止嵌套对象全量转换；校验成本须在压测报告中量化 | **修订** |
| TC-02 | 热路径不得访问数据库，不得执行 Sourcemap 解析 | 允许**一次批量持久化**（`createMany`）与**一次批量入队**；禁止在热路径做指纹、Sourcemap、聚合、告警评估 | **修订** |
| TC-03 | 禁止 `Scope.REQUEST` | 保持 | 保持 |
| TC-04 | 必须使用 Fastify 适配器 | **删除**；Express 是选定实现 | **删除** |
| TC-05 | 数据隔离在数据访问层强制 | 保持 | 保持 |
| TC-06 | SDK 不得扩展原生原型，不得覆盖全局函数 | 不扩展原型；对 fetch/XHR/console/history 的包裹必须透传原语义、可还原、`initArgus` 幂等、失败静默 | **修订** |
| TC-07 | SDK 采集逻辑异常隔离、失败静默 | 保持 | 保持 |
| TC-08 | 查询必须显式携带 `projectId` | 保持 | 保持 |
| TC-09 | 压测固定 CPU 与连接数 | 保持 | 保持 |
| TC-10 | 指纹输入可从 `error_events.payload` 重建 | 保持 | 保持 |
| TC-11 | 采样用确定性哈希，禁止随机数 | 保持；v1.1 实现 | 保持 |
| TC-12 | 趋势/排行/概览读预聚合表 | 保持；**问题列表不得用 `_count(events)` 扫明细** | **加强** |
| TC-13 | 退场通道独立鉴权、上限、裁剪 | 修订为：v1.0 退场走 `fetch(keepalive)` + `pagehide`，上限 20 条 / 64KB，裁剪优先级 错误 > 面包屑 > 性能；不实现 sendBeacon | **修订** |

### 4.7 非功能需求（NFR）重基线

| 编号 | 原目标 | 现状 / 实测 | v2.0 目标 | 处置 |
| --- | --- | --- | --- | --- |
| NFR-1.1 | 5000 req/s @ 2 核（批量 50） | 331 events/s（单条） | 批量后 `events/s` ≥ 3× 单条基线；报告实测值 | 重基线 |
| NFR-1.2 | P99 ≤ 100 ms @ 2 核 | p99 241 ms（单条，50 并发） | 批量端点报告 p50/p99；不设硬门禁 | 重基线 |
| NFR-1.3 | 队列消费 ≥ 20 万事件/分钟 | ≈ 63 events/s ≈ 3,780/min | 不承诺；报告写「持续负载下积压线性增长，停压后收敛」 | 撤销数字 |
| NFR-1.4 | 1000 万事件聚合 P95 ≤ 500ms | 无数据集 | 只承诺「趋势/排行/概览读 `issue_stats_hourly`」 | 撤销数字 |
| NFR-1.6 | 首屏可交互 ≤ 2s | 未测；旧包 1.81MB | v1.0 重新构建并记录体积；不做 Lighthouse 门禁 | 降级 |
| NFR-2.5 | 幂等 | 已实现（`event_id` 主键 + `processed_at`） | 保持 | 保持 |
| NFR-3.x | 鉴权 / 隔离 / 私钥哈希 | 已实现 | 保持 | 保持 |
| NFR-5.5 | e2e 覆盖上报链路 | 2 个 e2e（health / ingest） | v1.0 加批量；v1.1 加归并全链 | 渐进 |

### 4.8 对外主张清单（简历 / 面试 / README 共用）

| 分类 | 可以说（有证据） | 需要限定 | 不能说 |
| --- | --- | --- | --- |
| 架构 | 三进程（api / worker / web）+ PG + Redis + Prometheus/Grafana 一键 compose | 「一键」在 v1.0 才真正成立（当前 web 需手工镜像） | 「高可用」「多副本」「多地域」 |
| 队列 | 按项目分 BullMQ 队列，单项目积压不影响其他项目 | 单机、单 worker 容器 | 「支撑百万级租户」 |
| 限流 | Redis + Lua 滑动窗口，原子性；429 + `Retry-After` | 只有秒级；无月度配额 | 「完整配额体系」 |
| 归并 | `grouping_version` v1/v2 并存；`processed_at` 原子闸门保证幂等；小时聚合 + 6 条对账恒等式 | 受控重算未做；v1/v2 靠事件逐条选择 | 「算法升级零分裂」（当前不成立） |
| 压测 | 331 events/s、主线程 96.2%、3.08ms/req；加核无提升（已证伪）；worker ≈63 events/s | 同机压测；只发布相对提升 | 「5000 req/s」「单机万级」 |
| SDK | 7.5KB gzip；三通道 + 4 类面包屑 + Web Vitals 归因；会话 30 分钟 | v1.0 前无批量、无退场、endpoint 硬编码 | 「生产级 SDK」「零侵入」 |
| 交付 | 后端 CI 绿；16 单测 + 2 e2e；Grafana 面板可导入 | 看板/SDK 无测试；无公网地址 | 「全链路 CI/CD」「已上线」 |

---

## 5. 发布列车与排期

### 5.1 总览

| 阶段 | 日期 | 可用工时 | 计划工时 | 交付物 | 决策门 |
| --- | --- | ---: | ---: | --- | --- |
| **G0 文档基线** | 11-04 ~ 11-09 | 10h | 10h | 本文件；进度/AGENTS/SRS errata；compose 修复；SDK `serverUrl` / 幂等；批量端点设计 | 11-09：文档不再自相矛盾 |
| **G1 批量链路** | 11-10 ~ 11-16 | 15h | 12h | SDK 批量缓冲 + 退场；`POST /api/v1/envelope`；e2e | 11-16：50 条批量可入库、可归并 |
| **G2 数字与叙事** | 11-17 ~ 11-23 | 15h | 15h | R1 vs R2 压测；报告更新；问题列表去明细扫描；demo app 切换 | 11-23：批量 `events/s` ≥ 3× |
| **G3 v1.0 交付** | 11-24 ~ 11-30 | 15h | 12h | compose 一键；根 README；CI；截图/录屏；tag | **11-30：v1.0 必须可演示** |
| **G4 数据生命周期** | 12-01 ~ 12-07 | 15h | 14h | 30 天清理；补扫/重驱动；e2e 全链 | 12-01：拍板 v1.1 深度项 |
| **G5 一致性** | 12-08 ~ 12-14 | 15h | 14h | 确定性采样；深度项前半 | 12-14：深度项完成 60% |
| **G6 v1.1 收口** | 12-15 ~ 12-21 | 15h | 11h | 深度项收尾；文章；tag | **12-21：硬停止，不再加功能** |

### 5.2 v1.0 任务表（P0–P6，合计 49h）

> 任务包编号 P0–P6 只是本文件的包 ID，与 §4 的优先级 P0/P1/P2 **无关**。

| ID | 任务 | 工时 | 完成定义（DoD） | 依赖 |
| --- | --- | ---: | --- | --- |
| **P0** | 文档与一致性 | 2h | 本文件落盘；`docs/进度与决策.md` 更新到 11-04；`AGENTS.md` 的文档地图指向本文件；SRS errata 清单（§10）建立 | — |
| **P1** | SDK 可部署 + 批量 + 退场 | 10h | 见 §5.3 | — |
| **P2** | 批量接入端点 | 11h | 见 §5.4 | P1.3 的协议 |
| **P3** | 热路径与列表卫生 | 3h | 问题列表去掉 `_count(events)`，列表只展示 `times_seen`；详情页可保留单问题 `_count`；移除未使用的 mongoose 依赖；「全新问题」在列表可识别（可选） | — |
| **P4** | 压测对照 | 9h | 见 §5.5 | P2 |
| **P5** | 一键、CI、文档 | 11h | 见 §5.6 | P1/P2 |
| **P6** | 演示素材 | 3h | 3–5 张截图、3 分钟录屏、演示账号与脚本、看板重新构建并记录体积 | P5 |

> 可用 55h，计划 49h，留 6h 缓冲。若 11-30 仍未完成，按 §5.8 削减，不要顺延到 12 月挤占 v1.1。

### 5.3 P1 · SDK 详细任务

| ID | 任务 | 工时 | DoD |
| --- | --- | ---: | --- |
| P1.1 | `serverUrl` 配置 | 2h | `initArgus({ serverUrl })` 推导 `/api/v1/envelope` 与 `/api/v1/performance`；不传时保留 `localhost:3000` 默认值；README 更新 |
| P1.2 | `initArgus` 幂等 + 日志收敛 | 1h | 二次调用直接返回并 `console.warn`；生产默认不打印每条上报成功日志；调试开关 `debug` |
| P1.3 | 批量缓冲 + 退场冲刷 | 3h | 队列上限 20 条 / 64KB / 5s；`pagehide` 或 `visibilitychange=hidden` 时 `fetch(keepalive)` 冲刷；失败重试 1 次；按「错误 > 面包屑 > 性能」裁剪并计数 |
| P1.4 | 传输与异常隔离 | 1h | 所有 flush 路径包 `try/catch`；上报失败不抛到宿主；`event_id` 去重仍在 SDK 侧生成 |
| P1.5 | 版本与发布 | 1h | `SDK_VERSION` 与 `package.json` 都到 `0.2.0`；`npm run build`；`npm pack`；GitHub Release `v0.2.0`；README 的安装 URL 更新 |
| P1.6 | demo app 切换 | 2h | `测试代码/demo-app` 改用 `serverUrl` + 批量；本地跑通错误、性能、Sourcemap 三条链路 |

**关键设计约束**：

- 批次大小默认 **20**（退场上限），常规上限 **50**；两者不要混淆。
- 请求体必须显式控制在 1MB 以内；超限先按优先级裁剪，不发超大请求。
- 退场只用 `fetch(keepalive)`；**不实现 `sendBeacon`**，因此服务端不需要 `?key=` 分支（TC-13 修订）。
- 同一 `event_id` 在重试与退场重复投递时由服务端主键去重；SDK 不做持久化队列。
- 测试底线：e2e 覆盖批量 + 手工验证 20 条 / 64KB / `pagehide` 三个边界；若时间允许，补 Vitest 单测（+3h），不阻塞发版。

### 5.4 P2 · 批量端点详细任务

| ID | 任务 | 工时 | DoD |
| --- | --- | ---: | --- |
| P2.1 | DTO + 控制器 + 守卫 | 3h | `POST /api/v1/envelope`；`{ events: [...] }`；单批 ≤ 50 条；`class-validator` 扁平校验；复用 `IngestRateLimitGuard` 的 key 解析与窗口，但**按事件数计数**（`events.length`），不是按请求数 |
| P2.2 | 持久化 + 去重 + 会话 | 4h | `createMany({ skipDuplicates: true })`；`duplicates = n - accepted`；同一批内按 `session_id` 去重后 `touch`；批量入队用 `addBulk`（每个事件一个 job，jobId = `toJobId(event_id)`）；**duplicate 分支若 `processed_at IS NULL` 则重新入队**（自愈，覆盖「入库成功但入队失败」） |
| P2.3 | 请求体上限与响应 | 1h | Express JSON limit 显式设为 **1MB**；超限 413；批量成功 202；`addBulk` 失败返回 500（SDK 重试）；单条端点保持 201；响应含 `accepted` / `duplicates` |
| P2.4 | e2e | 2h | 50 条 → 202、入库 50 行、重复事件 `duplicates` 正确；无 key → 401；非法机制 → 400；> 1MB → 413 |
| P2.5 | 文档 | 1h | README 与 SRS errata 写清「批量端点无 projectId，项目由公钥决定」；SDK 协议表更新 |

**关键设计约束**：

- **不做 write-behind**：事件先持久化再入队，返回 202。理由：Redis 未挂卷，先入队会丢；补扫依赖 `processed_at IS NULL`，先入库才能兜住。TC-02 按此修订（D-102）。
- `sessions.touch` 不能逐事件调用；按 `session_id` 去重，最多 N 次（N = 不同会话数）。
- 单条端点不删；老版本 SDK 继续可用。

### 5.5 P4 · 压测对照详细任务

> 口径说明：本节的 R1/R2 是 v2.0 的对照标签 —— R1 = 单条 `POST /api/v1/error`，R2 = 批量 `POST /api/v1/envelope`；**不是** SRS §13.1 的 Express/Fastify 矩阵（已随 Fastify 一起废弃）。R3（可选）= 批量 + 去掉 `sessions.touch`。

| ID | 任务 | 工时 | DoD |
| --- | --- | ---: | --- |
| P4.1 | `bench.mjs` 批量模式 | 2h | `--envelope` + `--batch 50`；每请求 50 条唯一 `event_id`；**同一批共享 1 个 `session_id` / `user_id`**（模拟同一页面，避免 50 次会话 upsert 污染对照）；payload 约 75KB；预检仍检查 key / 限流 / 服务可达 |
| P4.2 | 跑 R1 / R2 | 3h | 同一 `docker-compose.bench.yml`（2 核、`RATE_LIMIT_ENABLED=false`、`LOG_LEVEL=warn`）；每组前 `TRUNCATE` + 清 BullMQ + 等 3s；50 并发 × 30s × 3 轮；输出 CSV 与中位数 |
| P4.3 | 更新报告 | 3h | `bench/压测报告.md` 新增「R1 单条 vs R2 批量」章节：`req/s`、`events/s`、p50/p99、错误/超时、主线程成本/事件；给出拐点是否移动与归因；保留原有 R1 章节 |
| P4.4 | 可选 R3 | 1h | 若时间允许：批量 + 去掉 `sessions.touch` 的对照，量化会话写入的成本；不做也不影响 v1.0 |

**报告必须写明的限制**：

- 压测机与被测服务同机；只发布相对提升，不发布「生产环境绝对值」。
- 批量后 `events/s` 的分母是「事件」而不是「请求」；不要与单条 `req/s` 直接比。
- R1 的 B2 口径是「每请求 1 个 session」，R2 是「每请求 50 条共享 1 个 session」；请求级会话语义一致，事件级不同。这个口径要写进对照表脚注，避免被质疑「同时改了两个变量」。
- `autocannon` 不提供 p95，用 p97.5 并注明。
- 每组必须清表 + 清队列；否则会出现 15% 的假差异（报告 §8 已有反例）。

### 5.6 P5 · 一键、CI、文档详细任务

| ID | 任务 | 工时 | DoD |
| --- | --- | ---: | --- |
| P5.1 | compose 一键修复 | 2h | `web` 加 `build: { context: ../dashboard }`（或 compose profile）；`backend/.env.example` 补齐；干净环境 `docker compose up -d --build` 后 `http://localhost:8080` 可登录；记录启动耗时 |
| P5.2 | 根 README | 5h | 项目一句话 + 架构图（Mermaid）+ 技术栈 + 一键启动 + SDK 三步接入 + CLI 上传 map + 压测结论 + 设计取舍 + **明确未实现清单** + 三个仓库链接 |
| P5.3 | CI 扩展 | 3h | `.github/workflows`：backend 保持；dashboard 加 `npm ci && npm run build`；SDK 加 `npm ci && npm run typecheck && npm run build && npx size-limit`；size-limit 配置 `gzip ≤ 15 KB` |
| P5.4 | 子 README 指针 | 1h | backend / dashboard README 从模板改为「本项目是什么 + 怎么跑 + 指向根 README」，不再保留 Nest/Vite 模板正文 |

### 5.7 v1.1 任务表（H1–H7，合计约 39h）

| ID | 任务 | 工时 | 完成定义（DoD） | 优先级 |
| --- | --- | ---: | --- | --- |
| **H1** | 30 天保留清理 | 6h | Worker 内每日任务；复用 `EvaluatorLock` 的分布式锁模式（独立 key）；分批 5k 删除 `error_events` / `performance_metrics` / `sessions` 超过 30 天的数据；`--dry-run` 输出将删除行数；指标计数；单测覆盖「边界 30 天」 | 必须 |
| **H2** | 补扫 / DLQ 重驱动 | 4h | 扫描 `processed_at IS NULL AND timestamp > now() - 7d`，按项目重新入队；DLQ 可重驱动；指标 `backfill_scanned/requeued`；单测 | 必须 |
| **H3** | 确定性采样 | 8h | `initArgus({ sampleRate })`；FNV-1a 哈希 `user_id → session_id → 匿名 ID`，`hash % 10000 < rate * 10000`；同一用户稳定；看板标注「采样率 X%，估算值」；不做服务端强制采样 | 应该 |
| **H4** | e2e 全链 | 4h | 批量上报 → 归并 → 问题列表可见 → 小时聚合；Sourcemap 符号化一例；告警触发一例（mock Webhook）；CI 绿 | 必须 |
| **H5** | 受控重算（二选一） | 12h | `recompute` dry-run 输出影响面（合并/拆分/受影响事件数）；幂等重算 v1→v2；可中断续跑；前后对比报告；不阻塞 ingest。**若 14h 内未完成，降级为「dry-run + 影响面报告」，不做实际重算** | 可选 |
| **H6** | 公网部署（二选一） | 10h | VPS + Caddy/HTTPS + 演示账号 + 限流 + 备份说明；公网 URL 可登录；README 加地址；**12-01 前必须有可用 VPS/域名，否则不启动** | 可选 |
| **H7** | 文章 + 收口 | 5h | 一篇 3000–5000 字文章（选题见 §7.3）；README 链接；`v1.1.0` tag（backend/dashboard）/ SDK `v0.3.0`；最终验收表打勾 | 必须 |

> v1.1 必须项：H1 + H2 + H4 + H7 = 19h；H3 = 8h；二选一 10–12h；合计 37–39h，符合 45h 预算。

### 5.8 决策门与削减顺序

**决策门**

| 日期 | 检查 | 不通过时 |
| --- | --- | --- |
| 2026-11-16 | 50 条批量是否 202 入库、e2e 是否过 | 砍 P3.3「全新问题」与 P6 素材，保 P2/P4 |
| 2026-11-23 | R2 `events/s` 是否 ≥ 3× R1 | 不强行凑数；报告写真实提升与原因，v1.0 仍可发 |
| 2026-11-30 | v1.0 六条是否全部满足 | 砍 P6 素材与 P3.3，保「一键 + 批量 + 报告 + README + CI」；**不允许把 v1.0 推过 12-07** |
| 2026-12-01 | H5 与 H6 选哪个 | 有 VPS/域名 → H6；否则 H5；都没有 → 两项都不做，用 3 周做 H1/H2/H3/H4/H7 + 分包 |
| 2026-12-14 | 深度项是否完成 60% | 未完成则放弃，转 H7 文章与收口 |

**削减顺序（从先砍到后砍）**

1. P6 演示素材（截图/录屏）→ 用 README 里的命令代替。
2. P3.3「全新问题」标识。
3. P4.4 可选的 R3 对照。
4. P5.4 子 README 指针（根 README 仍要写）。
5. P1.4 重试（保留批量与退场）。
6. **不能砍**：P1.1/P1.3、P2、P4.2/P4.3、P5.1/P5.2/P5.3。

**如果只剩 30 小时**：只做 P1.1 + P1.3 + P2 + P4.1–P4.3 + P5.1 + P5.2（最小版）。这样仍有「批量提升 + 一键 + README」三件硬证据；采样/重算/看板新功能全部放弃。

### 5.9 版本与 tag

| 仓库 | v1.0 tag | v1.1 tag | 说明 |
| --- | --- | --- | --- |
| `backend` | `v1.0.0` | `v1.1.0` | annotated tag；推送后 `git push origin v1.0.0` |
| `dashboard` | `v1.0.0` | `v1.1.0` | 同上 |
| `Argus-Util` | `v0.2.0` | `v0.3.0` | SDK 单独版本号；与 GitHub Release 的 tgz 对应 |

> `m7-final` **不创建**。M7 已被拆入 v1.0；再打 `m7-final` 只会让 tag 与实际交付物对不上。tag 名一旦对外引用就不再移动。

---

## 6. 验收标准

### 6.1 当前已满足（可直接演示）

- [x] 一个项目可通过公钥上报，事件入库且项目归属由公钥决定（`test/ingest.e2e-spec.ts`）
- [x] 同一 `event_id` 重复上报不产生第二行（同上）
- [x] 同一类错误按指纹归并，`times_seen` / `users_seen` 正确累计
- [x] 问题状态可在未处理 / 已解决 / 已忽略 / 已归档间流转；已解决再出现会回归为未处理
- [x] Sourcemap 上传后，堆栈显示源码文件名/函数名/行号；未上传时降级并提示「未符号化」
- [x] 概览页有错误数、问题数、新问题数、PV / UV / 错误率
- [x] 性能页有 LCP / CLS / INP 分位趋势与慢页面
- [x] 告警规则可建、可评估、可 Webhook 推送，静默期内不重复，历史可查
- [x] API 与 Worker 双 `/metrics`，Prometheus 抓取，Grafana 面板自动加载
- [x] backend CI 执行 build + unit + e2e
- [x] 压测报告有机器规格、payload、连接数、3 轮中位数、拐点与线程级归因

### 6.2 v1.0 验收清单

- [ ] 干净机器 `docker compose up -d --build` 后，`http://localhost:8080` 可登录并看到项目
- [ ] `backend/.env.example` 存在，README 不依赖未提交的 `.env`
- [ ] SDK `initArgus({ serverUrl })` 可指向非 localhost 后端
- [ ] demo app 的错误在 10 秒内出现在看板
- [ ] 按 README 三步接入一个新项目 ≤ 5 分钟（手工走查）
- [ ] `POST /api/v1/envelope` 接受 50 条 / 1MB，返回 202 与正确的 `accepted` / `duplicates`
- [ ] SDK 批量缓冲 + `pagehide` 冲刷生效；单页 10 个错误产生的请求数 ≤ 2
- [ ] R2 `events/s` ≥ 3× R1；`errors = 0`、`timeouts = 0`
- [ ] 压测报告新增 R1/R2 章节，含方法与限制说明
- [ ] 问题列表不再对 `error_events` 做 `_count` 子查询
- [ ] backend / dashboard / SDK 三个 CI 全绿；SDK size-limit ≤ 15KB gzip
- [ ] 根 README 包含：介绍、架构图、一键启动、SDK 接入、CLI、压测结论、未实现清单
- [ ] 3–5 张截图 + 3 分钟录屏 + 演示脚本
- [ ] 三个仓库工作区干净，tag 已推送到远端
- [ ] 对外主张清单（§4.8）中的「不能说」没有被写进 README

### 6.3 v1.1 验收清单（按选做项打勾）

- [ ] 30 天清理任务可 `--dry-run`，删除量正确，`issue_stats_hourly` 不受影响
- [ ] 明细过期后，趋势 / 排行 / 概览仍可查询
- [ ] 补扫任务能把 `processed_at IS NULL` 的事件重新归并
- [ ] DLQ 可重驱动，且有指标
- [ ] 采样对同一用户稳定；看板标注采样率与估算性质
- [ ] e2e 覆盖「批量 → 归并 → 问题 → 统计」全链
- [ ] （若选 H5）受控重算 dry-run 输出合并/拆分影响面，重算幂等
- [ ] （若选 H6）公网地址可登录，演示账号可用，限流与备份说明齐全
- [ ] 技术文章发布，README 有链接
- [ ] `v1.1.0` / SDK `v0.3.0` 已打 tag 并推送

### 6.4 明确放弃的验收项（不删除，改为「不承诺」）

| 原验收项 | 处置 | 理由 |
| --- | --- | --- |
| 纯静态 HTML 一行 `<script>` 接入 | 不承诺 | 只有 ESM 产物；IIFE 不做 |
| Vue 与 React 各接入一次 | 只保留 React demo | 第二套框架不增加技术证据 |
| 关页瞬间错误零丢失 | 部分承诺 | 只保证 `fetch(keepalive)` + `pagehide` 的批次；弱网/浏览器差异不承诺 |
| 服务端停机 30 秒后补发 | 不承诺 | 无离线队列；只保证入库后的事件可补扫 |
| 退场 `fetch` + `sendBeacon` 双路径 | 不承诺 | 只做 `fetch(keepalive)` |
| 采样一致性 | v1.1 选做 | 不做则移除字段 |
| 指纹重算 dry-run 与幂等 | v1.1 选做 | 12h；不做则明确「v1/v2 并存，历史不重写」 |
| 30 天保留 + 分区 | 部分承诺 | 只做 30 天删除；不做分区 |
| 1000 万事件 P95 | 不承诺 | 无数据集；不做数字 |
| `docker compose up` 一键（含 web） | v1.0 承诺 | 当前缺口，P5.1 修 |
| Lighthouse 前后对比 | 不承诺 | 不做 |
| 公网演示地址 | 条件承诺 | 有资源才做；否则录屏 |

---

## 7. 演示与叙事

### 7.1 5 分钟演示脚本

| 时间 | 画面 | 要讲的一句话 |
| --- | --- | --- |
| 0:00–0:30 | 登录 → 项目列表 → 概览 | 「三个进程、PG + Redis + 监控，一键起；先看整体错误数、PV/UV、错误率」 |
| 0:30–1:20 | demo app 触发 TypeError / Promise rejection / 资源 404 | 「SDK 三通道采集；不是 mock，是真浏览器错误」 |
| 1:20–1:50 | 刷新看板，问题列表出现新问题 | 「10 秒内可见；同一指纹归并，次数和影响用户分别累计」 |
| 1:50–2:40 | 问题详情：源码帧、源码上下文、面包屑、原始事件 | 「Sourcemap 把压缩位置还原；面包屑还原用户操作路径」 |
| 2:40–3:10 | 性能页 LCP/CLS/INP | 「三大 Web Vitals 带归因；性能与错误共用会话」 |
| 3:10–3:40 | 告警规则 → 触发 → 历史 | 「阈值 + 静默期 + Webhook；不重复轰炸」 |
| 3:40–4:20 | Grafana + 压测报告 | 「平台自身也可观测；压测定位到主线程 96.2%，加核无用；批量后 events/s 提升 X 倍」 |
| 4:20–5:00 | 架构图 + 取舍清单 | 「哪些做了、哪些没做、为什么」 |

**演示前必须做的三件事**：

1. 先上传 Sourcemap（`argus-cli --release ...`），再制造错误；否则会看到 v1 未符号化帧。
2. 清空/重置 demo 数据，保证概览与告警阈值好看；记录 demo 账号。
3. 关闭限流或把 `rate_limit_per_sec` 调高，避免演示时 429。

### 7.2 简历条目（只在 v1.0 完成后使用）

1. **批量上报与吞吐**：「将单条同步上报改造为 50 条/请求的批量端点（`createMany` + 批量入队 + 202），在 2 核、50 并发、3×30s 的固定条件下，`events/s` 从 331 提升至 X（≥3×），p99 变为 Y（按实测）；用 autocannon + 线程级采样定位主线程 3.08ms/req 的天花板，证伪『加核可解』。」
2. **按项目隔离**：「按项目拆分 BullMQ 队列（`error-events-<projectId>`）+ Redis + Lua 滑动窗口限流；单项目洪峰只影响自身队列，配合 429 + `Retry-After`。」
3. **归并幂等**：「用 `UPDATE ... WHERE processed_at IS NULL RETURNING` 做归并声明闸门，保证重复投递/重试下 `times_seen` 不重复累计；小时聚合表 + 6 条恒等式对账支撑趋势与排行。」
4. **SDK**：「7.5KB gzip 的浏览器 SDK：三通道错误、4 类面包屑、LCP/CLS/INP 归因、30 分钟会话；批量缓冲 + `pagehide` keepalive 冲刷，失败静默。」
5. **可观测性**：「API 与 Worker 双 `/metrics` + Prometheus + Grafana provisioning；pino 结构化日志 + requestId 跨进程串联。」
6. **交付**：「三仓库独立 CI（build/unit/e2e/size-limit）+ 全栈 compose 一键启动 + 根 README 与压测报告。」

> 每一条都要求：有代码位置、有报告数字、有可复现命令。没有的条目删掉，不要凑数。

### 7.3 文章选题（按素材丰度排序）

1. **《331 events/s 之后：一次从线程级采样到批量上报的性能归因》**（首选）
   - 素材：压测报告 §4–§7；主线程 96.2%；加核无提升；A/B 行锁实验；批量改造前后。
   - 卖点：不是「我用了什么」，而是「我如何证伪一个错误假设，并找到真正的杠杆」。
2. **《按项目分队列：让一个租户的洪峰不淹掉别人》**
   - 素材：`project-worker.manager.ts`、限流 fail-open、队列隔离。
3. **《为什么趋势图不能查明细表：小时聚合与 6 条对账恒等式》**
   - 素材：`issue-stats.ts`、`stats-reconcile.cjs`、30 天保留。

---

## 8. 风险与应对

| # | 风险 | 影响 | 应对 |
| --- | --- | --- | --- |
| R-01 | 4 周做不完 v1.0 | 高 | §5.8 决策门 + 削减顺序；11-30 必须发版，允许功能少，不允许文档假 |
| R-02 | 批量改造引入丢事件 | 高 | 先入库再入队；`addBulk` 失败返回 500，由 SDK 重试；重试命中 duplicate 且 `processed_at IS NULL` 时重新入队；v1.1 的 H2 补扫兜底；e2e 覆盖重复/部分重复 |
| R-03 | 压测数字不可比 | 中 | 固定 2 核、50 并发、30s×3、同 payload、每组清表+清队列；报告写明同机限制 |
| R-04 | compose 在干净机器仍失败 | 中 | P5.1 用「删镜像/卷」的测试环境跑一遍；把命令写进 README；web 加 build |
| R-05 | 公网部署安全/成本 | 中 | 仅在 12-01 有 VPS/域名时做；限流、演示账号、禁 admin 暴露、备份说明；否则录屏 |
| R-06 | 文档再次漂移 | 中 | 本文件 + SRS errata；每次发版更新 §6；CI 不检查文档，但 README 的命令必须自己跑通 |
| R-07 | 数据/密钥硬编码（`load-test.mjs` 旧问题） | 中 | 压测统一用 `BENCH_KEY`；seed 幂等；demo 账号写进 README 但不写死私钥 |
| R-08 | 30 天清理误删 | 中 | dry-run 先出数量；分批删除；先删 `performance_metrics` 再删 `error_events`；测试库验证 |
| R-09 | 受控重算影响面失控 | 中 | 先 dry-run；先打 tag；幂等 + 可中断；只对指定 release 重算；前后对比报告 |
| R-10 | 采样让 PV/UV 失真被质疑 | 低 | 界面标注采样率与估算性质；README 写口径；采样不做服务端强制 |
| R-11 | 时间被新想法吸走 | 高 | 新需求一律进 v1.2 backlog；不在当前迭代插入（沿用 SRS §13.4 变更流程） |
| R-12 | 看板首次重新构建暴露 TS/依赖问题 | 中 | `dist` 停留在 10-24，源码到 10-30；P5.1/P5.3 先跑 `npm run build`，预留 2–4h 修类型错误；必要时先 `tsc --noEmit` 定位 |

---

## 9. 决策记录

| # | 决策 | 理由 | 日期 | 状态 |
| --- | --- | --- | --- | --- |
| D-101 | 不迁移 Fastify，维持 Express；删除 TC-04，SRS 同步改 | 压测已证明瓶颈在主线程（3.08ms/req），框架替换收益低；迁移会牵动 multipart/CORS/校验 | 2026-11-04 | 生效 |
| D-102 | 批量端点采用「`createMany` + 入队 + 202」，不做 write-behind | Redis 未挂卷，先入队会丢；先入库才能用 `processed_at` 补扫兜底；实现风险低 | 2026-11-04 | 生效 |
| D-103 | Sourcemap 解析继续在 Worker 进程内，不引入 `worker_threads` 池 | 已在 ingest 热路径之外；线程池增加复杂度但不增加用户价值 | 2026-11-04 | 生效 |
| D-104 | 不引入 ClickHouse、不做 1000 万数据集与 P95 数字 | 无真实压力与数据；PostgreSQL + 小时聚合足够支撑当前叙事 | 2026-11-04 | 生效 |
| D-105 | 退场只做 `fetch(keepalive)` + `pagehide`，不做 `sendBeacon`/`?key=` | sendBeacon 不能设请求头，需服务端改鉴权与日志脱敏；收益不抵成本 | 2026-11-04 | 生效 |
| D-106 | 30 天保留只做批量删除，不做月度分区；受控重算列为 v1.1 选做 | 分区迁移风险高；重算 12h，优先级低于「可演示」 | 2026-11-04 | 生效 |
| D-107 | 公网部署改为条件项，默认本地 compose + 录屏 | 域名/备案/成本/安全不确定；录屏同样能证明可运行 | 2026-11-04 | 生效 |
| D-108 | 对外只发布相对提升（≥3×），不再宣称 5000 req/s / 千万级 P95 | 原目标已被实测推翻；假数字的面试风险远大于收益 | 2026-11-04 | 生效 |
| D-109 | TC-06 改为「不扩展原型 + 包裹必须透传/可还原/幂等」 | 面包屑需要包裹 fetch/XHR/console/history；原「不得覆盖任何全局函数」与功能自相矛盾 | 2026-11-04 | 生效 |
| D-110 | 不创建 `m7-final`；v1.0 用 `v1.0.0`，SDK 用 `v0.2.0` | M7 已拆入 v1.0；旧 tag 名会与交付物错位 | 2026-11-04 | 生效 |
| D-111 | 批量端点用 `POST /api/v1/envelope`，不带 `:projectId` | 项目身份只来自公钥（TC-05），与单条端点一致；少一个可伪造/需二次校验的字段 | 2026-11-04 | 生效 |

---

## 10. 与 SRS v1.1 的差异清单（Must Read）

> 本表是「SRS v2.0 全文重写」的输入。在全文重写完成前，凡与本表冲突，以本表为准。

| SRS 位置 | 原文 / 原目标 | v2.0 事实 / 决定 | 类型 |
| --- | --- | --- | --- |
| §1.3 M2 | 5000 req/s @ 2 核 | 实测 331 events/s；批量后只承诺 ≥3× 相对提升 | 指标重基线 |
| §1.3 M3 | P99 ≤ 100ms | 实测 241ms；批量报告实测，不设硬门禁 | 指标重基线 |
| §1.3 M6 | 1000 万事件 P95 ≤ 500ms | 撤销；只承诺聚合表读取约束 | 撤销 |
| §5.1 FR-1.1 | `<script>` / ESM / npm 三种接入 | 只有 ESM + npm tgz；不做 IIFE | 降级 |
| §5.1 FR-1.2 | `Argus.init({ dsn })` | v2.0 形态为 `initArgus({ key, serverUrl, release, environment })` | 改名/改形 |
| §5.1 FR-1.7 | 手动 `captureException` / `captureMessage` | 未实现；不做 | 不做 |
| §5.1 FR-1.11 | FP / FCP / LCP / CLS / INP / TTFB | 只做 LCP / CLS / INP | 降级 |
| §5.1 FR-1.13 | 白屏检测 | 不做 | 不做 |
| §5.1 FR-1.15 | 确定性采样 | v1.1 选做；不做则移除字段 | 延后 |
| §5.1 FR-1.16 | 批量上报 | v1.0 做 | 补齐 |
| §5.1 FR-1.17 / 1.24 | `fetch` + `sendBeacon` 双通道，64KB / 20 条 | v1.0 只做 `fetch(keepalive)` + 20 条 / 64KB；不做 sendBeacon | 降级 |
| §5.1 FR-1.18 | 指数退避 + IndexedDB 离线补发 | 只做 1 次重试；不做离线队列 | 降级 |
| §5.1 FR-1.19 | 请求体 gzip | 不做 | 不做 |
| §5.1 FR-1.20 | 不覆盖全局函数 | 包裹 fetch/XHR/console/history，但要求透传、可还原、幂等 | 修订 |
| §5.2 FR-2.1 | `POST /api/v1/envelope/:projectId` | v1.0 `POST /api/v1/envelope`，项目由公钥决定 | 路径变更 |
| §5.2 FR-2.3 | Fastify JSON Schema，422 | Express + class-validator，400/413 | 修订 |
| §5.2 FR-2.5 | 入队即返 202 | `createMany` + 入队后 202；单条保持 201 | 修订 |
| §5.2 FR-2.7 | 100 条 / 1MB | 50 条 / 1MB（SDK 批次 20） | 调整 |
| §5.2 FR-2.8 / 2.11 | cluster / 503 | 不做 | 不做 |
| §5.3 FR-3.5 | `worker_threads` 池 | Worker 进程内解析 | 修订 |
| §5.3 FR-3.10 | 过期 release 清理 | 不做 | 不做 |
| §5.4 FR-4.9 / 4.10 | 手动合并 / 自定义规则 | 不做 | 不做 |
| §5.4 FR-4.11 | 30 天保留 + 分区 | v1.1 只做 30 天批量删除；不做分区 | 降级 |
| §5.4 FR-4.13 / 4.14 | 受控重算 | v1.1 选做；不做则明确「v1/v2 并存，历史不重写」 | 延后 |
| §5.5 FR-5.5 / 5.6 | 角色 / 轮换 | schema 有 role，但无角色鉴权 UI；轮换不做 | 降级 |
| §5.6 FR-6.2 / 6.4 / 6.5 | 分钟级 / 丢弃计数 / 配额 | 不做 | 不做 |
| §5.8 FR-8.4 | 新增 / 回归标识 | 回归后端有；新增标识 v1.0 可选补 | 部分 |
| §5.8 FR-8.12 / 8.13 / 8.16 | Release 页 / 完整设置页 / 深色 | 不做 | 不做 |
| §5.9 FR-9.3–9.7 | releases / projects / monitor / recompute | 只做 sourcemaps upload | 降级 |
| §8 | 接口清单 | 以实际控制器为准；`/health` 已拆 live/ready；批量端点新增 | 修订 |
| §9.1 | Fastify / pnpm / ClickHouse | Express / npm + 三仓库 / 不引入 | 修订 |
| §9.2 | TC-01/02/04/06/13 | 按 §4.6 修订或删除 | 修订 |
| §10 / §12 / §13.1–13.2 | 14 周 / 验收 / 压测矩阵 | 本文件取代 | 取代 |

---

## 11. 本周（11-04 ~ 11-09）立即行动

| 顺序 | 动作 | 工时 | 产出 |
| --- | --- | ---: | --- |
| 1 | 评审并确认本文件；有异议先改文件，不先写代码 | 1h | 确认版 |
| 2 | 更新 `docs/进度与决策.md` 到 11-04；`AGENTS.md` 文档地图加本文件；建立 SRS errata（§10 表） | 2h | 三处指针一致 |
| 3 | P5.1：`web` 加 build + `backend/.env.example`；删镜像/卷跑一次 compose | 2h | 干净机器可登录 |
| 4 | P1.1 + P1.2：`serverUrl`、`initArgus` 幂等、日志收敛 | 3h | SDK 可指向非 localhost |
| 5 | 设计 `POST /api/v1/envelope` 的 DTO 与 202 响应；先写 e2e 骨架 | 2h | P2 可开工 |
| **合计** | | **10h** | 本周目标：文档一致 + compose 一键 + SDK 可配置 |

> 本周不碰的内容：Fastify、ClickHouse、看板新页面、采样、重算。它们分别在「明确不做」或 v1.1。

---

## 附录 A · 证据索引

| 主题 | 位置 |
| --- | --- |
| 三仓库 HEAD / tag | 本文 §1.1；`git log --oneline` / `git tag --list` |
| 单条上报控制器 | `backend/src/error-events/error-events.controller.ts:44` |
| 同步写库 + `sessions.touch` | `backend/src/error-events/error-events.service.ts:101-135` |
| 按项目队列 / job 契约 | `backend/src/queue/queue.constants.ts`；`backend/src/grouping/project-worker.manager.ts` |
| 归并幂等闸门 | `backend/src/grouping/error-event.processor.ts:171-186` |
| v1/v2 指纹选择 | `backend/src/grouping/error-event.processor.ts:203-241` |
| 小时聚合 / 对账 | `backend/src/grouping/issue-stats.ts`；`backend/scripts/stats-reconcile.cjs` |
| 问题列表 `_count` | `backend/src/issues/issues.service.ts:14,77,140,174,191` |
| `sample_rate` 只回显 | `backend/src/projects/projects.service.ts:84,126` |
| 限流 Lua | `backend/src/ratelimit/rate-limit.service.ts:44-60` |
| 告警静默条件更新 | `backend/src/alerts/alert-evaluator.service.ts:192-205` |
| Sourcemap 解析 | `backend/src/grouping/sourcemap-lookup.service.ts:162-171` |
| 双 `/metrics` | `backend/src/metrics/*`；`backend/deploy/prometheus/*`；`backend/deploy/grafana/*` |
| CI | `backend/.github/workflows/ci.yml` |
| e2e | `backend/test/health.e2e-spec.ts`；`backend/test/ingest.e2e-spec.ts` |
| 压测报告 | `backend/bench/压测报告.md`（§4 并发扫描 / §6 A/B / §7 四核与线程级） |
| 压测脚本 | `backend/scripts/bench.mjs`；`backend/docker-compose.bench.yml` |
| compose web 手工镜像 | `backend/docker-compose.yml` 的 `web` 服务（只有 `image: argus-dashboard`） |
| 看板路由 | `dashboard/src/router.tsx` |
| 设置页只有告警 | `dashboard/src/pages/SettingsPage.tsx:24-28` |
| 看板旧产物 | `dashboard/dist/assets/index-CsXmA8h-.js`（1,812,963 B，2026-10-24） |
| SDK 硬编码 endpoint | `Argus-Util/sdk/index.ts:235,238` |
| SDK 无 sendBeacon（注释自承） | `Argus-Util/sdk/index.ts:1322-1323` |
| SDK 单条传输 | `Argus-Util/sdk/index.ts:1327-1361` |
| SDK `initArgus` | `Argus-Util/sdk/index.ts:1384` |
| SDK 已知限制 | `Argus-Util/README.md:103-118` |
| SDK 体积 | `Argus-Util/dist/sdk/index.js`（23,383 B；gzip 7,526 B，2026-11-04） |
| demo app | `测试代码/demo-app/src/main.tsx` |
| 旧 M7 规划 | `Argus-M7-规划.md`（已被本文件取代） |
| 进度文档（过期） | `docs/进度与决策.md:67`（M7 仍写「规划中」，最后更新 10-26） |

## 附录 B · 口径约定

- **events/s**：每秒**事件**数；批量模式下 `req/s × 每请求事件数`，不能与单条 `req/s` 直接比。
- **req/s**：每秒**请求**数；autocannon 的 `rps`。
- **PV**：`sessions` 中的页面会话数；**UV**：去重用户数（匿名设备不计入 UV）。
- **错误率**：出过错的会话数 ÷ 总会话数；开启采样时标注估算。
- **拐点**：吞吐不再随并发增长、且延迟开始非线性上升的并发值；用 1 / 10 / 50 / 200 扫描。
- **符号化**：`v2-symbolicated` 指指纹使用 Sourcemap 还原后的帧；`v1-raw` 指压缩产物位置。
- **补扫**：对 `processed_at IS NULL` 的已入库事件重新入队，不是「重新上报」。
- **受控重算**：按指定 `grouping_version` 从 `error_events.payload` 重建指纹并更新问题记录；不是「重新采集」。

---

**文档结束**
