# cf-tg-checkin 五大功能扩展方案

> 入站 Webhook 网关 · 回复数据提取 · 条件分支与智能重试 · 关键词监控转发 · 任务模板库
>
> 基线：`mihucho/cf-tg-checkin` main（commit `c931b92`，v0.23.9）

---

## 0. 总纲

### 0.1 定位变化

从「Telegram 定时签到」升级为「**Telegram 自动化控制台**」：签到只是第一个模板，五项能力共用同一套底座——MTProto 直连、Durable Object alarm 调度、内嵌 SQLite、触发 DSL、管理界面。不换技术栈、不加外部服务、不引入常驻进程。

### 0.2 现状核实（方案的起点）

| 现状 | 位置 | 对方案的影响 |
|---|---|---|
| 任务步骤是线性数组，类型只有 `text/random/click/number/wait` | `backend/types.ts` `Step` | 条件分支新增一种步骤类型，不动任务模型骨架 |
| `ExecuteOutcome.replyFullText` 只有最后一条回复全文 | `backend/telegram/executor.ts` | 提取 MVP 可先跑；跨步骤提取需扩展 `replies[]` |
| 已有 `autoRetry`（失败后 tick 内立刻重跑一次） | `agent.ts` `tick()` 的链式重试 | 智能重试在其上做失败分类与退避，老开关行为不变 |
| 自定义模板 `{id,name,command}` ≤20 个，存 Settings | `types.ts`、`agent.ts` `/api/settings`、前端 `features/tasks/templates.ts` | 模板库是升级；读取路径需同步 |
| 任务导出/导入已有 | `agent.ts` `/tasks/export`、`/tasks/import` | 模板分享复用导入校验思路 |
| 所有状态变更走 `serialize()` | `agent.ts` | 新功能全部进同一队列 |
| alarm 候选集中在 `scheduleNextAlarm()`；tick 在无轮询/到期任务/删除时提前返回 | `agent.ts` | 新增定时源必须同时加进候选与提前返回判断 |
| tick 内一次 `withClient` 处理轮询与到期任务 | `agent.ts` `tick()` | 新网络动作搭同一连接，不额外建连 |
| 出站通知 11 种事件 + 钉钉/企微/飞书/通用 Webhook | `backend/notify/` | 新事件只往事件目录里加 |
| schema 迁移已有固定写法：`CREATE TABLE IF NOT EXISTS` + 初始化里 `try/catch ALTER TABLE` | `backend/db.ts`、AGENTS 硬约束 #6 | 新表新列沿用这一写法，不引入迁移框架 |
| `taskToCommand()` 被 `/tasks/export` 等接口用于回显可编辑命令 | `agent.ts` | 新增任务字段必须能往返 DSL，不能只做单向输出 |

### 0.3 设计原则

1. **单账号、单 DO 不变**。新表全部进 DO 内嵌 SQLite，不加 D1/KV/队列服务。
2. **发送类副作用可追溯**。待发动作先落库再发送，结果回填；外部重试靠幂等键去重。MTProto 发送与落库无法原子提交，语义是「不丢、外部重试不重发」，不是严格恰好一次。
3. **默认保守**。新功能默认关闭或最严限额，用户显式开启才放宽。
4. **结构化优先，DSL 互逆**。新配置先有 JSON 模型和 UI，DSL 同步补齐。
   **DSL 的互逆范围写死为「可执行配置」**：凡是影响执行、发送、解析结果的字段（调度、目标、步骤、branch 条件与动作、提取规则的名称/类型/正则、重试次数/退避/重试条件）必须能编码进 DSL 并往返一致；
   **只影响展示或告警的附属配置**（提取规则的 `unit`、`alert`、`aggregate`、`thresholdBasis`，模板元数据，运行态字段）不写入 DSL，以任务 JSON 导出/导入为准。
   任务含附属配置时，「复制指令」旁给出提示「含统计方式/单位/告警等附属配置，请用导出获取完整配置」；`taskToCommand()` 不负责、也不声称覆盖这部分。
5. **向后兼容**。老任务、老模板、老导出文件原样可用；新字段可选，缺省即旧行为。
6. **可观测**。新动作写日志，`LogSource` 扩为加 `webhook`、`monitor`，日志页可按来源过滤。

### 0.4 实施顺序

| 阶段 | 内容 | 理由 | 预估（单人） |
|---|---|---|---|
| Phase 0 | 底座：日志来源、模块抽分、tick 扩展点 | 后续功能共用 | 1–2 天 |
| Phase 1 | 入站 Webhook 网关 | 独立、见效快、不碰执行器 | 4–6 天 |
| Phase 2 | 回复数据提取 | 执行器改动小，为模板库提供规则模型 | 4–5 天 |
| Phase 3 | 条件分支 + 智能重试 | 改执行器核心，放在底座稳定之后 | 10–14 天 |
| Phase 4 | 任务模板库 | 模板格式要装下提取规则与条件步骤 | 4–6 天 |
| Phase 5 | 关键词监控转发 | 轮询成本与封号风险最高，最后做 | 5–7 天 |

每个 Phase 独立可发布，按 `minor` 递增版本号。合计约 6–8 周（业余时间）。

---

## 1. Phase 0 · 底座

### 1.1 数据表与迁移

沿用现有模式，不引入 schema 版本表：

- 新表加入 `db.ts` 的 `SCHEMA`（`CREATE TABLE IF NOT EXISTS` + 索引）；
- `tasks` 新列在 `Store` 构造函数末尾追加 `try/catch ALTER TABLE ... ADD COLUMN`；
- 所有新表读写封装在 `Store` 方法里，业务模块不直接写 SQL。

### 1.2 日志来源

`LogSource` 增加 `"webhook" | "monitor"`，`logs.source` 是 TEXT 无需迁移；日志页来源筛选同步增加。

### 1.3 模块拆分

`agent.ts`（3662 行）只保留路由分发与 tick 编排，新逻辑按域建文件：

```
backend/
├── gateway.ts        # 通道模型、鉴权、限流、队列消费
├── metrics.ts        # 提取规则、时间序列、告警
├── flow.ts           # 条件步骤判定、失败分类、重试策略
├── monitor.ts        # 监控规则、匹配、轮询、去重
├── templates.ts      # 模板 schema、内置目录、脱敏、导入校验
└── notify/events.ts  # 新事件目录项
```

纯函数（匹配、校验、解析）放各文件导出，便于单测；需要 `Store` 的方法由 `agent.ts` 注入或接收 `Store` 参数。

### 1.4 tick 扩展

`tick()` 顺序：

1. 不依赖连接的检查（日报/周报/存储/成功率）
2. 判定本轮是否有事可做：触发轮询、到期任务、延迟删除、**到期 Webhook 队列、到期监控**
3. `withClient` 内依次处理：延迟删除 → Webhook 队列 → 触发轮询 → 监控轮询 → 到期任务
4. `scheduleNextAlarm()` 候选新增：队列最早重试时间、监控最早轮询时间
5. 触发类功能入队后**主动唤醒**：Webhook 入队、监控新建/启用时立刻调用 `scheduleNextAlarm()`，不依赖下一次 Cron 兜底

约束：

- 一轮 tick 复用同一次 `withClient`，各功能独立 `try/catch`，单个功能异常不拖垮任务执行。
- **全局时间预算**：每次 tick 设截止时间（默认 20 秒，低于 DO 执行上限）；队列、监控、轮询、任务按剩余预算分片处理，到点即停，未处理项保持 pending/游标不动，留给下一轮或 alarm，绝不因一个新功能挤占到到期任务。
- 网络/连接类失败沿用现有「重连一次」策略（`isConnectionError`），业务错误不重试（AGENTS #10）。
- 外层连接失败时只顺延「到期任务」，不把队列/监控失败算到任务头上。

---

## 2. Phase 1 · 入站 Webhook 网关

### 2.1 场景

外部系统调接口，用已登录 TG 账号把消息发到预设群/频道/收藏夹：GitHub Actions 构建失败、网站监控报警、博客/RSS 更新、NAS 脚本通知。

### 2.2 核心模型：通道（Channel）

每个通道预先绑定目标、模板和限额，外部只能往通道投递，不能指定任意目标。

```jsonc
// hook_channels
{
  "id": "ch_...",                 // 出现在 URL，不是秘密
  "name": "CI 报警",
  "target": { "kind": "chat", "id": "-100123...", "title": "运维群" },
  "threadId": null,
  "template": "🚨 {{title}}\n{{body}}",  // 缺省直接发 body
  "enabled": true,
  "ratePerMinute": 10,
  "ratePerDay": 200,
  "createdAt": 0, "lastUsedAt": null
  // token 只存哈希
}
```

### 2.3 接口

```
POST /api/hook/:channelId
Authorization: Bearer <token>        // 兼容 X-Hook-Token
Idempotency-Key: <可选>
Content-Type: application/json

{ "title": "构建失败", "body": "main 分支 CI 红了", "url": "https://..." }
```

`text/plain` 也接受，作为 `body` 发送。

响应：

| 情况 | 状态码 | 响应 |
|---|---|---|
| 已入队 | 202 | `{ id, queued: true }` |
| 幂等键重复 | 200 | `{ id, duplicated: true }` |
| token 错误 / 通道停用 | 401 / 403 | 统一 `{ error }`，不区分细节 |
| 超限流 | 429 | `Retry-After` |
| 过大 / 格式错 | 413 / 400 | |

### 2.4 鉴权与路由

- `/api/hook/*` 在 `backend/index.ts` 登录校验**之前**放行：路径用精确正则 `^\/api\/hook\/[A-Za-z0-9_-]+$` 匹配，不走 Cookie、不走 `originRejected`，只做方法检查（仅 POST）、单独 16 KB 体积上限、`no-store`。
- **专用转发路径**：现有 `proxyToAgent()` 会丢弃 `Authorization` / `X-Hook-Token` / `Idempotency-Key` / `X-Hook-Signature` 并把 body 解码重编码，不能用于 hook。新增独立转发函数：以 `request.body` 原始字节流转发（不经过字符串解码，保证 HMAC 校验原始字节），仅透传白名单头 `content-type`、`authorization`、`x-hook-token`、`idempotency-key`、`x-hook-signature`、`x-hook-timestamp`、`x-cf-colo`。
- 通道与 token 哈希在 DO SQLite，**token 校验在 DO 内 `serialize()` 里完成**（Worker 不查 token，避免额外 DO 往返和缓存轮换不一致）。校验用 SHA-256 哈希 + `constantTimeEqual`。
- 创建通道生成 32 字节随机 token，只展示一次；支持轮换（旧 token 立即失效）与吊销。
- 可选 HMAC 模式：`X-Hook-Signature: sha256=...` 对原始 body 字节计算；防重放要求请求带 `X-Hook-Timestamp`（±5 分钟）且必须带 `Idempotency-Key`（密钥/时间戳/幂等键参与签名）。HMAC 密钥只存服务端、不回传。
- 限流：单通道分钟/天 + 全局每天默认 500 + 同内容 60 秒去重（持久化 `content_hash`）；无效 token 按来源 IP 单独限速（如 30 次/分钟），防探测。幂等键长度 ≤128；同一通道同一幂等键、payload 哈希不同返回 409。
- 内容：渲染后单条 ≤4000 字符（TG 上限 4096），超长截断并标注；模板占位符只做文本替换，不解析外部 Markdown/HTML。
- **目标脱敏与写回**：通道 `target` 会存 `accessHash`；所有接口回传 `target` 时必须走现有 `redactTarget()`。更新通道用字段白名单；目标身份（username/id）未变时服务端保留已有 `accessHash` 等隐藏元数据，身份变化才重新解析；客户端不能写 `token_hash` / `hmac_secret`。

### 2.5 队列表与消费

```sql
CREATE TABLE hook_channels (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  target TEXT NOT NULL, thread_id INTEGER, template TEXT,
  token_hash TEXT NOT NULL, hmac_secret TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  rate_per_minute INTEGER NOT NULL DEFAULT 10,
  rate_per_day INTEGER NOT NULL DEFAULT 200,
  created_at INTEGER NOT NULL, last_used_at INTEGER
);
CREATE TABLE hook_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL,
  idempotency_key TEXT,
  payload TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending/sent/failed
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL, sent_at INTEGER, error TEXT
);
CREATE UNIQUE INDEX idx_hook_idem ON hook_queue(channel_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX idx_hook_due ON hook_queue(status, next_attempt_at);
```

- 入队后立即调用 `scheduleNextAlarm()`，队列候选使 alarm 在 `now + 5s` 触发（5 秒是 `scheduleNextAlarm` 现有最小提前量），不依赖 Cron 兜底。
- 每轮 tick 取到期 `pending` 最多 20 条，逐条发送；连接类失败按 1/5/15 分钟退避，最多 3 次后标 `failed` 并写日志；业务错误不重试。
- 发送成功只记 message id；若发送成功后进程被驱逐导致状态未回填，重试可能造成重复投递——接受这一 at-least-once 边界，UI 与文档写明；幂等键只保证外部客户端重试不重发。
- `sent` / `failed` 记录保留 7 天清理（分批删除，单批 ≤200 行，接入 tick）。
- 删除通道时同时删除其 `hook_queue` 记录与日志关联 key；保留的投递审计按日志 2000 条统一裁剪。
- 幂等键存 `payload` 哈希：同通道同幂等键且 `content_hash` 相同返回 `duplicated`，不同返回 409。
- 入队请求同内容 60 秒去重基于渲染前内容哈希。

### 2.6 UI

设置页新增「入站 Webhook」分组（顶部导航不变）。分组顶部固定说明部署前提：

- 域名如果挂了 **Cloudflare Access**，外部系统会被 Access 拦截登录，无法调用 `/api/hook/*`。**推荐做法**：在 Access 里为 `/api/hook/*` 路径添加 Bypass 策略，管理界面继续受 Access 保护，接口安全边界由通道 token 承担。
- 备选：外部系统改用 `*.workers.dev` 地址调用。**禁止**把 workers.dev 主机名整体加入 `ALLOWED_HOSTS` 了事——那会让管理界面也绕过 Access，只剩登录密码。采用该方式时必须在 `backend/index.ts` 里加主机名级路由限制：当请求主机是 `*.workers.dev` 时只放行精确匹配 `/api/hook/<channelId>` 的路径，其余路径（含静态资源与 `/api/*`）一律 403；同时在 `ALLOWED_HOSTS` 中加入该主机名。

页面内容：

- 通道列表：名称、目标、今日已受理/上限、最近投递、启停
- 新建弹窗：选目标（复用目标解析）、模板、限额；创建后一次性显示 URL + token + curl 示例
- 详情：轮换 token、测试发送、最近 20 条投递记录

### 2.7 验收

- curl 投递后下一轮 tick 发出；同一幂等键重复请求返回 `duplicated`
- token 错误 401、停用 403、超限 429、超大 413
- token 哈希与目标 `accessHash` 不回传；日志不出现 token 明文
- 走 workers.dev 时非精确 `/api/hook/<channelId>` 路径返回 403
- 单元测试：哈希校验、模板渲染、限流窗口、幂等去重、退避时间

### 2.8 不做

- 请求里任意指定目标
- 图片/文件（先只发文本）
- 同步返回 TG message id

---

## 3. Phase 2 · 回复数据提取

### 3.1 规则模型

```jsonc
// Task.extractRules?: ExtractRule[]
{
  "id": "r_...",
  "name": "积分",
  "kind": "number",              // number | text
  "pattern": "当前积分[：:]\\s*([\\d,]+)",
  "unit": "分",
  "alert": {
    "onChange": true,
    "thresholdAbove": null,
    "thresholdBelow": null,
    "deltaAtLeast": 100
  }
}
```

- 预设模板：积分 / 余额 / 排名 / 连续天数 / 金币等常见正则，选预设改名字即可；高级用户手写。
- 试算：编辑规则时粘贴样本或取该任务最近 `replyFullText` 实时预览，试算不通过不能保存。
- 校验：pattern ≤200 字符、可编译；**安全子集检查**：拒绝反向引用（`\1` 等）、嵌套量词（`(a+)+`、`(a*)*` 等）及可识别的高风险回溯结构；保存时试算并计时，输入截断 4000 字符。正则校验不通过直接拒绝保存，不编造超时机制。

### 3.2 执行器扩展

`ExecuteOutcome` 增加：

```ts
replies: { stepIndex: number; text: string; at: number }[];
```

在 `agent.ts` 拿到执行结果后逐条规则匹配：在全部回复中**从后往前**找第一处命中，捕获组 1 为值。提取失败不影响任务成败，只记 warn 日志。数字解析去千分位、支持小数与负数。

### 3.3 存储与查询

```sql
CREATE TABLE metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL, target_key TEXT NOT NULL DEFAULT '', rule_id TEXT NOT NULL, rule_name TEXT NOT NULL,
  value_num REAL, value_text TEXT, raw TEXT, at INTEGER NOT NULL, log_id INTEGER
);
CREATE INDEX idx_metrics_task ON metrics(task_id, target_key, rule_id, at DESC);
```

- 每次执行都存；**多目标任务按 `target_key`（目标去重 key）分别记录**，API/概览明确按目标返回序列，不把多个目标的最后一条混在一起比较。
- 原始点保留 400 天，定期（分批 ≤200 行）清理并纳入存储告警；删除任务时一并删除其 metrics。
- `GET /api/metrics?taskId=&targetKey=&ruleId=&days=30`：序列 + 最新值 + 较昨日/较上周变化。
- `GET /api/metrics/overview`：服务端聚合概览所需卡片数据。
- `POST /api/extract/test`：规则样本试算。

### 3.4 告警

新增通知事件 `metric_changed`、`metric_threshold`，走现有通知管线；同一规则告警最短间隔 1 小时。

### 3.5 UI

- 任务编辑器「数据提取」分组：规则列表、预设选择、正则、样本试算、告警设置
- 概览页指标卡片：名称、当前值、较昨日变化、迷你趋势线；点开看 30/90 天图（SVG，不引图表库）
- 任务详情显示该任务最新指标

### 3.6 DSL（可执行配置互逆）

```
#extract:积分                                  # 预设（预设自带 kind 与 pattern）
#extract:"积分":number="/当前积分： ([\d,]+)/"
#extract:"等级":text="/等级[：:]\\s*(\\S+)/"
```

- 自定义规则编码 `名称 + kind + pattern` 三项可执行字段；名称按现有 `quoteIfNeeded` 规则加引号与转义；正则**整体加引号**（`"/pattern/"`），允许出现字面空格，引号内的 `\"` 与 `\\` 按现有 tokenizer 转义规则处理。
- 同一任务内规则名称唯一（解析时重复名称报错）。
- 预设简写只在「名称与内置预设完全一致且 kind/pattern 与预设一致」时使用；否则输出完整形式，避免往返后 pattern 被预设覆盖。
- `unit` 与 `alert` 属于附属配置，**不写入 DSL**，按 §0.3 的边界由 JSON 导出承担；含这两项时「复制指令」显示提示。
- `taskToCommand()` 对任意 `extractRules` 输出可执行配置等价文本；解析后名称/kind/pattern 完全一致。
- `tests/roundtrip.test.ts` 覆盖：预设、自定义 number/text、含空格/中文名称、正则含字面空格与引号、重复名称报错。

### 3.7 验收

- 配置积分规则执行后概览出现指标卡，值与回复一致
- 样本试算与真实提取一致；病态正则保存被拒
- 值变化触发通知且按防抖不刷屏；提取失败任务仍判成功
- 单元测试：预设正则、千分位/小数/负数解析、多回复取最新、裁剪

---

## 4. Phase 3 · 条件分支与智能重试

### 4.1 条件步骤

新增 `branch` 步骤类型，看「上一步回复 + 当前按钮」决定动作：

```jsonc
{
  "type": "branch",
  "when": { "contains": "已签到" },   // contains | notContains | regex | buttonExists
  "then": { "action": "stop-ok" }
}
```

| action | 语义 | 场景 |
|---|---|---|
| `stop-ok` | 立刻结束判成功 | 已签到、已领取 |
| `stop-fail` | 立刻结束判失败 | 账号异常、活动结束 |
| `click` | 点指定按钮后继续 | 请先关注 → 点关注 |
| `send` | 发指定文本后继续 | 固定口令 |
| `retry-task` | 结束本次，按重试策略稍后整任务重跑 | 太频繁、系统繁忙 |
| `skip-next` | 跳过下一步 | 已有菜单 |

约束：单任务 branch ≤5，不嵌套；`click` / `send` 复用现有 Step 字段。无上一步回复按不命中处理并记日志。

执行器主循环改为带程序计数器的循环，支持 `stop-*` 提前返回、`skip-next`；每步回复写入 `replies[]` 供 branch 判断；branch 计入 `taskBudgetMs`。

### 4.2 智能重试

```jsonc
// Task.retryPolicy?: RetryPolicy
{
  "maxAttempts": 3,                    // 含首次
  "backoffMinutes": [5, 15, 45],
  "retryOn": ["timeout", "no-reply", "button-missing", "busy", "any"]
}
```

失败分类：

| 分类 | 例子 | 默认重试 |
|---|---|---|
| `timeout` / `no-reply` | 等不到回复 | 是 |
| `button-missing` | 菜单没刷出来 | 是 |
| `busy` | 回复含「太频繁/稍后再试」或 FloodWait | 是 |
| `rejected` | 明确拒绝、成功关键词未达成且有明确原因 | 否 |
| `auth` | 会话失效 | 否（走 session_expired 通知） |
| `config` | 目标解析不到、配置错误 | 否 |

执行器为失败出口返回**结构化结果**，重试策略只依赖它，不匹配中文文案：

```ts
interface ExecuteOutcome {
  // 现有字段不变
  failureKind?: "timeout" | "no-reply" | "button-missing" | "busy" | "rejected" | "auth" | "config";
  /** 本次执行是否已经产生不可逆副作用（已成功发出文本/点击按钮） */
  sideEffect?: boolean;
}
```

- 多目标任务逐个记录结果；已有目标成功时不再整任务重试。
- 自动重试只对 `sideEffect === false` 的失败生效；已产生副作用的失败（含多数 `timeout`）默认不重试，除非任务显式配置了幂等兜底（存在 `branch stop-ok` 或命中成功关键词），UI 开启重试时说明该边界。

护栏：

- 已命中成功关键词或 branch `stop-ok` 不重试。
- 旧 `autoRetry=true` 迁移为 `{ maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"] }`，保持「失败后立刻再跑一次」的旧行为；新策略按分类重试。`taskToCommand()` 对 `autoRetry=true` 输出 `#retry:2@0:any`，保证往返不丢。
- 每日重试上限 5 次：用独立列 `retry_count_day` 统计当日已发起重试次数（按 `Settings.timezone` 本地日，`retry_day` 变化时归零），与 `retry_attempt`（当前这条重试链的第几次尝试，成功/终态/新一轮调度时归零）分开，退避跨午夜时互不干扰。次数耗尽才计入 `failStreak`；现有自动暂停机制继续生效。
- 手动执行不读取也不新建重试链；手动执行成功时清掉该任务残留的 `retry_at`。

### 4.3 重试调度（独立列，不碰 `next_run_at`）

`next_run_at` 只属于原调度，重试不能覆盖它——否则 daily/window 任务会被 `decideRun` 的「今天已跑过」护栏跳过、once 任务会被提前停用、原定下一次定时也会丢。

- `tasks` 新增列：`retry_at INTEGER`、`retry_attempt INTEGER DEFAULT 0`（重试链内第几次）、`retry_day TEXT`（本地日 yyyy-mm-dd）、`retry_count_day INTEGER DEFAULT 0`（当日已发起重试次数，跨日或成功时归零）。
- **到期查询取并集并按任务去重**：`Store.dueTasks(now)` 按 `next_run_at` 取并**排除 `retry_at IS NOT NULL` 的任务**（待重试的任务不能被其他 alarm 再次当作普通到期任务选中）；新增 `Store.dueRetries(now)` 按 `enabled = 1 AND retry_at IS NOT NULL AND retry_at <= now`。tick 取两批并集，按任务 id 去重，每个任务只执行一次；若同一任务两批都命中（不应发生，防御性处理）按重试语义执行。
- **原调度只在终态推进一次**：中间重试不调用 `recordRun()`、不推进 `next_run_at`（`runSingleTask` 对带 `retry_at` 的执行跳过原本的 nextRunAt 重算）；成功或终态失败时清 `retry_at` 后再按现有规则推进一次 `next_run_at`。
- **护栏放行**：`decideRun` 增加 `retry` 选项；重试命中时跳过 `already-ran-today` / `too-soon` 判断，但仍检查 `enabled`、账号会话与时间预算。
- **写入时机**：失败并分类为可重试后，写 `retry_at = now + backoff`（按 `retry_attempt` 取 `backoffMinutes`，列表不足时取最后一项），`retry_attempt + 1`，`retry_count_day + 1`（跨日本地日先归零），写 `retry_day`；**不改 `next_run_at`**，不改 `failStreak`，不触发自动暂停，不推送 `run_failed`（记 info/warn 日志「已安排第 N 次重试」）。若每日重试次数已达上限则不再写 `retry_at`，直接按终态处理。
- **退避 0**：保持旧 `autoRetry` 语义，不能只靠 alarm（本轮到期批次已经选完，`retry_at = now` 不会再次被选中）。tick 在本轮任务执行结束后显式检查：本次失败且新写入 `retry_at <= now` 的任务，去重后在本轮内立即再跑一轮（每任务最多一次，受现有链式重试耗时上限约束）；预算不够或仍有待重试则由 alarm 唤醒。
- **终态**：成功时清空 `retry_at / retry_attempt / retry_day / retry_count_day`、`failStreak = 0`；不可重试或次数/每日上限耗尽时清空 `retry_at`，按现有 `recordRun` 记失败（此时才累加 `failStreak`、可能自动暂停、推送 `run_failed`），并重置 `retry_attempt`。once 任务在中间重试期间保持启用，终态才停用。
- **alarm**：`scheduleNextAlarm()` 候选加入 `Store.earliestRetryAt()`。
- branch 的 `retry-task` 复用同一套 `retry_at` 机制，计入每日重试上限。

### 4.4 DSL（可执行配置全量编码）

```
tg 9.30 签到 if:contains="已签到" stop-ok btn:每日签到
tg 9.30 /start if:contains="请先关注" btn:"关注频道" btn:签到 #retry:3@5,15,45:timeout,no-reply,busy
tg 9.30 签到 if:button="每日签到" skip if:regex="^已签到" stop-ok
```

- branch 条件四种写法：`if:contains="文本"`、`if:not="文本"`、`if:regex="正则"`、`if:button="按钮文本"`；引号内按 `quoteIfNeeded` 转义。
- branch 动作六种：`stop-ok`、`stop-fail`、`btn:"按钮"`（click）、`say:"文本"`（send）、`retry`（retry-task）、`skip`（skip-next）。
- 重试策略：`#retry:<maxAttempts>@<退避分钟,逗号分隔>[:<retryOn,逗号分隔>]`，`retryOn` 取 `timeout / no-reply / button-missing / busy / rejected / auth / config / any`；省略 `retryOn` 表示默认集合 `timeout,no-reply,button-missing,busy`。
- 上述可执行字段全部往返一致；`branch` 四种条件 × 六种动作、各失败分类、`any`、退避列表短于次数，均在 `tests/roundtrip.test.ts` 覆盖。
- `needsSayPrefix()` 把所有新保留字与修饰符前缀（`if:`、`#extract:`、`#retry:`、`stop-ok`、`stop-fail` 等）加入转义判断，并补「普通文本恰好长得像新语法」的往返用例。
- **新增字段闭环清单**：`extractRules` / `retryPolicy` 必须同步 `normalizeTaskInput()`（裁剪、类型、数量上限、正则安全校验）、`taskToExport()`、克隆/模板套用、`taskFingerprint()`（纳入可执行字段，仅附属配置不同不误判或按方案明确规则）、`db.ts` 读写列、`frontend/src/app/types.ts`。

### 4.5 UI

任务编辑器支持添加「条件」步骤，展示为「如果回复包含 [已签到]，就 [判成功并停止]」；重试策略放在进阶分组（次数、退避、重试条件）。日志详情显式记录 branch 命中结果。

### 4.6 验收

- 已签到场景第二次执行在 branch 停下判成功
- 请先关注场景点关注后完成签到
- 无回复按 5/15/45 退避，日志标第几次；成功后清零；退避期间原 `next_run_at` 保持不变，daily 任务重试不被「今天已跑过」拦截
- 明确拒绝不重试；老 `autoRetry` 任务行为不变
- 单元测试：判定矩阵、失败分类、`dueRetries` 并集去重（同任务两批命中只跑一次）、护栏放行、退避 0 同轮重跑、跨日重试计数、退避调度、once 终态停用、往返

### 4.7 不做

- 嵌套/循环/变量的通用流程引擎
- 验证码识别

---

## 5. Phase 4 · 任务模板库

### 5.1 模板包格式

```jsonc
{
  "schema": "cf-tg-checkin/template@1",
  "id": "example-bot-checkin",
  "name": "示例机器人每日签到",
  "description": "每天 9:30 签到并记录积分",
  "author": "example",
  "version": "1.0.0",
  "minAppVersion": "0.24.0",
  "category": "签到",
  "tags": ["每日", "按钮"],
  "variables": [{ "key": "time", "label": "签到时间", "default": "9.30" }],
  "task": {
    "name": "示例机器人签到",
    "targetHint": "@example_bot",
    "schedule": { "kind": "daily", "time": "{{time}}" },
    "steps": [],
    "successKeywords": ["签到成功", "已签到"],
    "extractRules": [],
    "retryPolicy": { "maxAttempts": 3, "backoffMinutes": [5, 15, 45] }
  }
}
```

### 5.2 来源

1. **内置目录**：`backend/templates/builtin/*.json` 由 `templates.ts` 打包引入；首批 10–20 个通用模板（通用签到、双层菜单签到、随机问候、积分记录等），全部使用占位符（`@example_bot`、`123456789`）。CI 校验 schema、变量、正则、DSL 往返、`minAppVersion`。
2. **我的模板**：从 `Settings.templates` 迁移到 `templates` 表（保留旧字段读取兼容，首次读取时迁移；`/api/settings` 现有读写路径同步改造），上限 50；任意任务可「存为模板」。
3. **导入分享（v1 无 URL 拉取）**：只支持粘贴 JSON / 上传文件。URL 远程导入在 Worker 里绕不开 DNS rebinding 防护成本，本版不做。导入必须先预览，确认后落库；逐条跑 schema 与 `parseTrigger` / 提取规则 / 条件规则校验，非法条目跳过并报告。模板是纯数据，schema 中无脚本字段。文件上限 64 KB、仅接受 JSON、条目上限 50。

### 5.3 脱敏

从任务生成模板时剥离 `accessHash`、数字目标 id（无 username 的目标提示手填）、手机号、token/密钥、日志与指标数据；导出前展示最终 JSON。

### 5.4 套用流程

选模板 → 填变量 → 预填任务编辑器 → 用户确认目标与时间 → 保存。内置模板只读，可复制为我的模板。

### 5.5 UI

任务页内容区新增「模板」入口（页签形式，不动顶栏）：分类筛选 + 搜索卡片列表，显示名称、说明、分类、来源（内置/我的/导入）；详情预览完整配置；「使用模板」进预填编辑器；「存为模板」「导出」「导入」在任务卡片菜单和模板页各一份。

### 5.6 验收

- 内置模板套用全流程与变量替换正确
- 老自定义模板迁移后可用
- 导出不含 accessHash / 数字 id / 密钥（测试断言）
- 恶意模板（超大、字段类型错、含脚本字段、病态正则）被拒并说明原因
- 单元测试：schema 校验、变量替换、脱敏、迁移、版本比较

---

## 6. Phase 5 · 关键词监控转发

### 6.1 模型

```jsonc
{
  "id": 1, "name": "优惠监控",
  "source": { "kind": "channel", "id": "@some_channel", "title": "..." },
  "include": ["优惠", "限免"],
  "exclude": ["广告", "推广"],
  "matchMode": "any",                // any | all
  "useRegex": false,
  "forwardTo": "self",
  "notify": true,
  "pollMinutes": 5,                  // 1–60
  "quietHours": { "start": 0, "end": 8 },
  "dailyCap": 50,
  "enabled": true,
  "lastMessageId": 12345
}
```

### 6.2 轮询

- 搭 tick 的连接：到期监控与触发轮询共用一次 `withClient`，多个监控批量处理。
- **游标与分页（从旧到新，禁止一次取最新一批）**：
  - 首次启用与**停用后重新启用**都重置基线：取当前最新消息 id 写入 `last_message_id`，不回放停用期间的积压；重新启用时 UI 提示「将忽略停用期间的新消息，从最新消息开始」。
  - 每轮拉取：以 `minId = last_message_id` 与 `offsetId` 向前回溯翻页（每页 50 条，单轮最多回看 10 页 = 500 条），直到某页不足 50 条或触到游标；结果按 id 升序排列。`messages.getHistory` 返回顺序是新→旧，`minId` 限制只取游标之后、`offsetId` 取上一页最旧 id 继续向旧翻。
  - 本轮最多处理升序后的前 50 条，处理完一条推进一次 `last_message_id`；剩余留给下一轮，绝不跳过未处理消息。
  - 单轮回看 500 条仍触不到游标（积压超 500）：写 warn 日志「积压超过 500 条，仅处理最近 500 条」，把游标推进到已回看窗口的最旧 id 再处理，明确丢弃更早积压，不静默丢失。
  - 实现前做 teleproto API 探针：确认 `messages.getHistory` 的 `minId` / `offsetId` 参数名、返回排序，以及 `messages.forwardMessages` 行为。
- 命中：优先原生 `forwardMessages`（保留出处）；禁转频道降级为复制文本 + 原消息链接。
- 去重：`monitor_hits` 唯一索引 `(monitor_id, source_msg_id)`，转发前插入 `forwarded=0`，成功后更新为 1；崩溃遗留的 `0` 记录不自动重转，避免重复。
- 防回环：来源不允许是控制会话、收藏夹或转发目标；自己发送的消息不命中（复用 `ownMessages` 逻辑）。
- 编辑消息不重新判定。
- 新建/启用监控后立即调用 `scheduleNextAlarm()`，按 `pollMinutes` 安排首次轮询。

### 6.3 限额与风险

- 监控上限默认 10；间隔 1–60 分钟；每日转发上限、单轮上限双保险。
- 1 小时内命中 >100 条自动暂停该监控并通知。
- FloodWait 整轮跳过并退避。
- 静默时段（跨午夜时按区间处理）只记录命中不转发不通知；时间用 `Settings.timezone`。
- 列表 / 详情 / 新建 / 更新接口回传的 `source`、`forwardTo` 目标一律走现有 `redactTarget()`，不回传 `accessHash`。
- 通知事件 `monitor_hit`，可关，走现有管线。

### 6.4 表

```sql
CREATE TABLE monitors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL, source TEXT NOT NULL,
  include TEXT NOT NULL, exclude TEXT NOT NULL DEFAULT '[]',
  match_mode TEXT NOT NULL DEFAULT 'any', use_regex INTEGER NOT NULL DEFAULT 0,
  forward_to TEXT NOT NULL DEFAULT 'self', notify INTEGER NOT NULL DEFAULT 1,
  poll_minutes INTEGER NOT NULL DEFAULT 5, quiet_hours TEXT,
  daily_cap INTEGER NOT NULL DEFAULT 50, enabled INTEGER NOT NULL DEFAULT 1,
  baseline_pending INTEGER NOT NULL DEFAULT 1,
  last_message_id INTEGER, last_poll_at INTEGER, next_poll_at INTEGER, backoff_until INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE monitor_hits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor_id INTEGER NOT NULL, source_msg_id INTEGER NOT NULL,
  matched TEXT, excerpt TEXT,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending/sending/confirmed/uncertain
  forwarded INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_hits_dedupe ON monitor_hits(monitor_id, source_msg_id);
```

- 命中状态机：写入 `pending` → 转发前改 `sending` → 成功后 `confirmed`；崩溃遗留的 `pending` 可安全重试，`sending` 视为 `uncertain`（不自动重转，UI 标记待核对提供手动转发/忽略），不静默丢弃。
- 停用/重新启用时置 `baseline_pending = 1`；下一步轮询先建基线再恢复。
- 命中记录保留 30 天，分批清理；删除监控时级联删除 `monitor_hits`。
- `scheduleNextAlarm` 加入最早 `next_poll_at` / `backoff_until` 候选。

### 6.5 UI

任务页新增「监控」页签：列表（来源、关键词、今日命中、开关）、新建弹窗（来源、关键词、排除词、转发去向、间隔、静默时段、上限）、命中记录；新建时提供「试运行」——取来源最近 50 条消息试匹配并预览。

### 6.6 验收

- 频道发命中消息，一个周期内转发并通知
- 监控游标：首次不回溯；单轮按 `minId` + `offsetId` 从旧到新翻页，只推进已处理消息，积压超限显式告警
- 洪泛自动暂停并通知；静默时段只记录
- 停用后重新启用重置基线，不补发停用期间消息；接口回传的目标不含 `accessHash`
- 单元测试：匹配（any/all/排除/正则）、游标推进、去重、限额、回环拒绝、静默时段跨午夜、重新启用基线重置

### 6.7 不做

- 实时监听（延迟 = 轮询间隔，UI 明示）
- 私聊监控
- 命中后自动回复/自动点击

---

## 7. 数据与接口清单

### 7.1 新增表

| 表 | Phase | 用途 |
|---|---|---|
| `hook_channels` / `hook_queue` | 1 | Webhook 通道与投递队列 |
| `metrics` | 2 | 指标时间序列 |
| `templates` | 4 | 我的模板（自 Settings 迁移） |
| `monitors` / `monitor_hits` | 5 | 监控与命中记录 |

`tasks` 加列：`extract_rules TEXT`、`retry_policy TEXT`、`retry_at INTEGER`、`retry_attempt INTEGER DEFAULT 0`、`retry_day TEXT`、`retry_count_day INTEGER DEFAULT 0`（Phase 2/3）。`steps` JSON 内新增 branch 类型，无需加列。`retry_at` 与 `next_run_at` 相互独立。

### 7.2 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/hook/:channelId` | 入站投递（token 认证，不经登录） |
| GET/POST/PATCH/DELETE | `/api/hooks`、`/api/hooks/:id` | 通道管理（登录态） |
| POST | `/api/hooks/:id/rotate`、`/api/hooks/:id/test` | 轮换 token、测试发送 |
| GET | `/api/metrics`、`/api/metrics/overview` | 指标序列与概览 |
| POST | `/api/extract/test` | 样本试算 |
| GET/POST/PATCH/DELETE | `/api/templates`、`/api/templates/:id` | 我的模板 |
| GET | `/api/templates/catalog` | 内置模板目录 |
| POST | `/api/templates/import`、`/api/templates/apply` | 导入预览、套用预填 |
| GET/POST/PATCH/DELETE | `/api/monitors`、`/api/monitors/:id` | 监控管理 |
| POST | `/api/monitors/test` | 关键词试运行 |
| GET | `/api/monitors/:id/hits` | 命中记录 |

全部同步 `docs/API.md`；新路由在 `agent.ts` 走统一 `json()`（`no-store`）；敏感字段（token 哈希、HMAC 密钥）永不回传，错误用 `publicError()`。

### 7.3 通知事件

`metric_changed`、`metric_threshold`、`monitor_hit`、`hook_failed` 加入事件目录与前端多选。

`notifyEvent()` 节流键补充主体键 `subjectKey`（如 `task:<id>:rule:<id>`、`monitor:<id>`、`hook:<id>`），避免不同规则/监控共用 global 节流桶互相压制；任务/监控详情里能定位到对应告警。

---

## 8. 风险总表

| 风险 | 涉及 | 对策 |
|---|---|---|
| 封号：发消息频率上升 | Webhook、监控、重试 | 通道限额、每日上限、退避、默认保守值；README 风险章节更新 |
| Token 泄露 | Webhook | 通道绑定目标、哈希存储、可轮换、限流、审计日志 |
| 重复副作用 | 重试、监控、Webhook | 幂等键、去重表、branch 兜底、发送前落库；文档说明 at-least-once 边界 |
| 正则病态卡死 DO | 提取、监控 | pattern 长度上限、输入截断、保存时试算；接受残余风险 |
| 存储膨胀 | metrics、hits、queue | 保留期清理 + 现有存储告警 |
| 模板带毒 | 模板库 | 纯数据 schema、导入预览、脱敏、尺寸限制；v1 不做 URL 拉取 |
| agent.ts 膨胀 | 全部 | 新逻辑进独立模块，`agent.ts` 只编排 |
| tick 新功能互相拖累 | 全部 | 功能级 `try/catch`、共享连接、单项失败不影响任务执行 |

---

## 9. 文档与发布

- 每个 Phase 一个小版本（`minor`），走现有 release 流程。
- README 功能表、触发语法、已知限制、封号风险同步更新（中英文）。
- `docs/API.md` 同步接口；`SECURITY.md` 补 Webhook 通道与模板导入威胁模型。
- 内置模板首批使用占位符，README 提供贡献模板的 PR 说明。

---

## 10. 提交前检查（每个 Phase 都要过）

- **测试可注入**：Agent 的 Telegram 调用通过可替换端口/工厂注入，单测用 Fake client 覆盖执行/重试/监控分支；路由与 DO SQLite/alarm 走集成测试；真实账号只做人工 smoke。新测试文件必须 import 进 `tests/index.test.ts`。
- 删除任务/通道/监控时级联清理关联表（metrics、hook_queue、monitor_hits），批量清理分批执行并接入 tick。

- `npm run check`（typecheck + 单测 + build + 产物导出检查）
- 改路由/DO 行为/数据读写 → `npm run test:integration`
- 改 DSL / `command.ts` → `tests/roundtrip.test.ts` 用例通过
- schema 改动走 `CREATE TABLE IF NOT EXISTS` + `ALTER TABLE` 幂等迁移
- 新 API 响应 `no-store`，敏感字段不回传
- 前端 375px / 1280px 验证，只用弹窗不用抽屉
- 面向使用者的改动写进 `CHANGELOG.md` 的 `[Unreleased]`
