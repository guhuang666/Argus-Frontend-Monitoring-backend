# 设计：Sourcemap 与堆栈符号化

> 这份文档回答：**报错堆栈为什么看不懂？`.map` 文件里到底有什么？CLI 是怎么把它变成可读位置的？**
>
> 操作步骤见 [backend README 的「端到端跑通」第 7 步](../README.md#7-上传-sourcemap让堆栈变成源码位置)。这份文档只讲原理。

---

## 1. 问题：压缩之后，堆栈就没有意义了

前端代码上线前会被压缩打包，三轮处理把可读的源码变成不可读的东西：

| 处理 | 原来 | 压缩后 |
|---|---|---|
| 删空格、合并行 | 几百行 | **挤成 1~2 行** |
| 改标识符 | `calculateTotal` | `a` |
| 合并文件 | 几十个模块 | 一个 `index-xxx.js` |

于是报错长这样：

```
TypeError: Cannot read properties of undefined
    at index-D0D76fcs.js:1:48213
```

**`1:48213` 对人没有意义**——那是一整行里的第 48213 个字符。真实位置可能是 `src/pages/Orders.tsx` 的第 42 行。

**Sourcemap 就是一张"位置对照表"**，把压缩后的位置翻译回源码位置。

<img src="./images/symbolicate-01-compressed-location.png" width="720" alt="问题模块显示的是压缩后的位置">

---

## 2. 第一步：让构建产出 `.map`

```ts
// vite.config.ts
export default defineConfig({
  build: {
    sourcemap: 'hidden',   // ← 关键
  },
})
```

`sourcemap` 有三个常用值，区别很大：

| 值 | 生成 `.map` | js 末尾留 `sourceMappingURL` | 适用场景 |
|---|---|---|---|
| `false`（默认） | ❌ | — | 不还原堆栈 |
| `true` | ✅ | ✅ | 浏览器 DevTools 自动加载——**等于把源码公开给所有访客** |
| **`'hidden'`** | ✅ | ❌ | **上传给监控平台用，用户看不到源码** |

**本项目用 `'hidden'`**：map 文件要交给后端做符号化，但不能让浏览器自动加载。

<img src="./images/symbolicate-02-vite-config.png" width="720" alt="在 vite.config.ts 里配 sourcemap">
<img src="./images/symbolicate-03-build-output.png" width="720" alt="npm run build 后产出 .map 文件">

---

## 3. `.map` 文件里有什么

它是一个 **JSON 文件**，遵循 Source Map Revision 3 规范，只有五六个字段：

<img src="./images/symbolicate-04-map-json.png" width="720" alt=".map 文件的 JSON 内容">

```json
{
  "version": 3,
  "file": "index-D0D76fcs.js",
  "sources": ["../src/App.tsx", "../src/pages/Orders.tsx"],
  "sourcesContent": ["import { Link } from 'react-router' ...", "..."],
  "names": ["Orders", "useState"],
  "mappings": "AAAA,IAAM,MAAM,GAAG;EACf,OAAO,CAAC;..."
}
```

| 字段 | 装的是什么 | 谁在用 |
|---|---|---|
| `sources` | 打包了哪些源文件（相对产物目录的路径） | 还原时告诉你"是哪个文件" |
| `sourcesContent` | **源文件的完整代码** | 还原时在界面上显示上下文那几行 |
| `names` | 压缩时被改名的标识符原名 | 把堆栈里的 `a` 还原成 `Orders` |
| `mappings` | **位置对照表（一串字符）** | 核心，下面单独讲 |

⚠️ **`sourcesContent` 意味着 map 文件里有你的全部源码**。所以：map 文件永远不能部署到公网，只能上传给可信的后端。

---

## 4. `mappings` 是什么

它是整份 map 里唯一难懂的部分。一句话：**一张被压缩过的坐标对照表。**

### 4.1 如果不用压缩，它应该长这样

```
压缩后 (第1行, 第0列)  ←  源码 App.tsx 第1行 第0列
压缩后 (第1行, 第4列)  ←  源码 App.tsx 第1行 第6列
压缩后 (第2行, 第0列)  ←  源码 App.tsx 第2行 第6列
```

### 4.2 为什么真实文件里是一串乱码

这张表有几十万条，直接写 JSON 会有几十 MB。所以做了三层压缩：

1. **只记"变化点"**：连续的字符跟着上一条走，不必逐个记
2. **只记差值**：不写"第 48250 列"，只写"比上一条多 37"
3. **数字换成单个字符**：`0` 写成 `A`，`+1` 写成 `C`，`+3` 写成 `G`

于是变成了：

```
AAAA,GACA;AACA
└──┬─┘└──┬─┘ └─┬┘
 第1行第1段 第1行第2段  第2行
```

用解析库把它展开后，就变成一眼能看懂的多层数组：

<img src="./images/symbolicate-05-mappings-array.png" width="720" alt="mappings 解析后的嵌套数组">

### 4.3 只有两个标点要记

| 标点 | 含义 |
|---|---|
| `,` | 同一行里的下一条记录 |
| `;` | 换到下一行 |

### 4.4 每条记录四个数字

顺序固定，都是**相对上一条的差值**：

```
[ 压缩后的列, 源文件在 sources 里的下标, 源文件的行, 源文件的列 ]
```

**换行时只有"压缩后的列"归零**，其余三个继续往后累加。这是手算时最容易错的地方。

### 4.5 内部坐标是 0-based

map 里所有行列都从 0 数，而浏览器堆栈和编辑器从 1 数。

**换算只在两处发生**：查表前 `-1`，展示时 `+1`。别的地方不要动（见 [设计-架构 4.5](./设计-架构.md)）。

### 4.6 实际不会手算

真实文件的 `mappings` 有几万段，必须用库：

```js
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping'

const map = new TraceMap(mapJsonString)
originalPositionFor(map, { line: 1, column: 48213 })
// { source: 'src/pages/Orders.tsx', line: 42, column: 7, name: 'renderOrder' }
```

---

## 5. 第二步：把 map 传到服务端

`argus-cli` 做这件事。它扫构建产物目录，把每个 `.map` 传到服务端并绑定到某个 `release`。

<img src="./images/symbolicate-06-cli-entries.png" width="720" alt="argus-util 里的两个入口：SDK 和 CLI">

```bash
# ① 只看清单，不联网、不需要私钥（建议每次都先跑）
npx argus-cli --release "web@1.0.0" --dir ./dist --dry-run

# ② 真传
npx argus-cli --release "web@1.0.0" --dir ./dist
```

清单里显示的是 **`.js` 的路径**（不是 `.map`），因为浏览器堆栈里出现的就是 `.js`。

私钥从**当前工作目录**的 `.env` 读（只认 cwd，不读 shell 环境变量）：

```ini
ARGUS_SECRET="argus_sec_xxxxxxxx"
```

<img src="./images/symbolicate-07-env-secret.png" width="720" alt="在 .env 里配置私钥">
<img src="./images/symbolicate-08-cli-upload.png" width="720" alt="执行上传命令">

### 5.1 `artifact_path` 存什么

```
磁盘：dist/assets/index-D0D76fcs.js.map
存成：/assets/index-D0D76fcs.js
```

规则：去掉 `.map` 后缀、去掉 origin、去掉 query、不带行列号、以 `/` 开头。

**为什么去掉 origin**：同一份产物可能被 localhost / CDN / 预发域名加载。带 origin，同一条记录会分裂成三条，worker 永远匹配不上。

### 5.2 三条对齐规则（错一条就永远"未符号化"）

| # | 规则 | 错了会怎样 |
|---|---|---|
| 1 | `--release` = SDK `initArgus` 里的 `release`，**逐字节一致** | map 绑到别的版本上，堆栈永远查不到 |
| 2 | `--url-prefix` = 产物实际部署前缀（Vite 的 `base`） | `artifact_path` 对不上，查不到 |
| 3 | 私钥和公钥属于**同一个项目** | map 传到 A 项目，事件记在 B 项目 |

这三条**都不会报错**，只会表现为"传了 map 但堆栈还是压缩位置"。这是最难排查的一类问题。

---

## 6. 第三步：服务端怎么用这些 map

```
事件到达 API
   ↓ 入队
worker 消费
   ↓
逐帧处理（一帧 = 堆栈里的一行）
   ├ 把 URL 归一化成 artifact_path（和 CLI 上传时同一套规则）
   ├ 按 (项目, release) 查有没有对应的 map
   ├ 有 → originalPositionFor 查表 → 得到源码位置
   ├ 没有 / 查不到 → 这一帧保持压缩位置
   └ 把源码位置写进 error_events.stacktrace_frames
```

**符号化是按帧独立的**，不是整条事件全有或全无。同一条堆栈里可以前几帧还原成功、后面几帧保持压缩位置。

**还原失败不抛错**，只降级显示压缩位置——否则会为了少一张 map 把整条真实错误推进死信队列。

上传成功后再报一次错，看板上「责任位置」就会变成源码位置：

<img src="./images/symbolicate-09-done.png" width="720" alt="符号化完成后的责任位置">

---

## 7. 本地验证的两个坑

**① 必须 `npm run build` + `npm run preview`，不能用 `npm run dev`**

dev 模式下 Vite 不做压缩，堆栈本来就指向源码文件，**根本不需要符号化**。上传了 map 也看不出任何变化。

**② `release` 改了要重新上传**

map 是按 `(项目, release)` 存的。改了版本号但没重新传 map，新版本就查不到。

---

## 8. 已知限制

| 限制 | 后果 |
|---|---|
| 没做 Sourcemap 的**源码内容校验** | map 和产物不匹配时不会报错，只会还原出错误的位置 |
| 单个 map 上限 50 MB | 超大 bundle 传不上去 |
| 不自动清理旧版本的 map | 每个 release 的 map 永久保留，占磁盘 |
| `sourcesContent` 全量入库 | 明细保留 30 天，磁盘占用随版本数增长 |
