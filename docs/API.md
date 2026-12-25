# cf-tg-checkin · 前端/后端接口契约

管理界面（`frontend/`，Vite 构建到 `dist/web`）通过下面这些 HTTP 接口和 Worker 通信。
所有接口都是 `application/json`；除 `/api/version`、`/api/login`、`/api/session`、`/api/logout` 与
`/api/hook/:channelId`（通道 token 认证，不走登录 Cookie）外都需要登录 Cookie。
所有 `/api` 响应都带 `cache-control: no-store`。
所有时间戳统一为 **epoch 毫秒**。
失败时返回 `{ "error": "原因" }` 且 HTTP 4xx/5xx。

## 认证

| 方法 | 路径 | 请求体 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/session` | – | `{ authenticated: boolean, needsSetup: boolean, turnstileSiteKey: string \| null }` |
| GET | `/api/update-check?refresh=1` | – | `{ current, latest, hasUpdate, url }`（由 **Worker** 用自己的构建版本回答，避免 DO 代码更新延迟导致误报；读取 GitHub `main` 的 `package.json` 与最新 Release，取较新者；Cache API 缓存 6 小时，构建 ID 变化自动失效，`refresh=1` 强制刷新） |
| GET | `/api/version` | – | `{ version: "0.19.2", commit: "e0d50af", buildId: "2026-10-25T01:51:59Z", worker: "cf-tg-checkin" }`（**公开**，无需登录） |
| POST | `/api/login` | `{ password: string, turnstileToken?: string }` | `{ ok: true }`（同时下发 HttpOnly Cookie）；失败可能返回 429 + `Retry-After` |
| POST | `/api/logout` | – | `{ ok: true }`（清除 Cookie；跨站 Origin 会被 403 拒绝） |

`needsSetup: true` 表示服务端还没配置 ADMIN_PASSWORD（需要在 Cloudflare 里设 secret）。
配置了 Turnstile 时，登录必须带 `turnstileToken`；未配置时该字段可省略。

## 全局状态

`GET /api/state` →

```jsonc
{
  "account": {            // 敏感字段已脱敏：phone → +861****0000，me.id → 765****321，apiId → 1234****6789
    "configured": true,          // 是否已填 apiId/apiHash
    "apiId": "1234****6789",     // 脱敏后的字符串（字段类型 number | string | null；短值只保留首字符）
    "phone": "+861****0000",     // 服务端已脱敏
    "signedIn": true,            // 是否已登录（有 session）
    "me": { "id": "765****321", "username": "example_user", "firstName": "示例用户" } | null,
    "connected": false,          // 当前是否有活跃 MTProto 连接（真值；空闲时就是 false）
    "lastConnectedAt": 1761234567890, // 最近一次成功连接的时间，null 表示还没连过
    "pendingLogin": null | { "phone": "+861****0000", "stage": "code" | "password" },
    "dc": 5 | null,             // 账号归属的 DC（登录时探测到才填）
    "lastError": "字符串或 null"
  },
  "settings": {
    "templates": [ /* 旧版兼容字段：{ id, name, command }，由 templates 表转换输出；上限 50 */ ],
    "timezone": 8,               // 时区偏移（小时，可带小数）
    "pollSeconds": 60,           // 触发器轮询间隔
    "triggerEnabled": true,      // 是否监听触发消息
    "controlChat": "self",       // 触发消息来源会话：self=收藏夹，或 @username / 数字 id / t.me 链接
    "adminUserId": "765****321", // 脱敏值；用 adminUserIdConfigured 判断是否已配置
    "adminUserIdConfigured": true,
    "defaultTarget": "",         // 触发消息解析不到目标时的兜底目标
    "stepPollSeconds": 3,        // 等下一步按钮/回复时，每隔多少秒查一次（1–30）
    "stepWaitSeconds": 30,       // 单次最多等多久（5–300）
    "cleanupPrevious": true,     // 全局：执行前是否删除上一次自己发的消息（任务里的开关仍可单独关闭）
    "notifyOnFailure": true,     // 任务失败时给自己发一条 Telegram 消息
    "notifyWebhook": "",         // 脱敏值（如 ?access_token=abcd****cdef）；留空保存 = 不修改
    "notifyWebhookConfigured": false, // 只读：地址是否已配置
    "notifyWebhookKind": "generic", // 推送渠道：dingtalk | wecom | feishu | bark | serverchan | pushplus | generic（自定义渠道）
                                    // 钉钉/企微用 markdown，飞书用交互卡片；Bark/Server酱/PushPlus 按各自接口发送
                                    // 通用 JSON 保留 taskId/taskName/ok/message/text/at，并带 event/tone/card
    "notifyWebhookSecret": "",   // 钉钉加签密钥：永远不回传，用 notifyWebhookSecretConfigured 表示是否已配
    "notifyWebhookSecretConfigured": false,
    "notifyEvents": ["run_failed", "auto_paused", "session_expired", "connection_error", "daily_digest"],
    "digestHour": 22,            // 日报时间（本地时区小时，0-23）
    "digestWeekday": 0,          // 周报发送日（0=周一 … 6=周日）
    "weeklyHour": 22,            // 周报时间（本地时区小时）
    "storageWarnPercent": 70,    // 存储告警阈值（%，0=关闭）
    "successRateThreshold": 80,  // 成功率告警阈值（%，0=关闭；窗口 7 天、样本≥3）
    "triggerPrefix": "tg",       // 触发前缀（默认 "tg"）：只有以它开头的行才当配置解析；空字符串=全部解析
    "turnstileSiteKey": "",      // 公开的 Turnstile Site Key（配了才在登录页出现验证框）
    "turnstileSecretConfigured": false // 只读：服务端是否已配置 Turnstile Secret（值永不回传）
  },
  "tasks": [ Task ],
  "logs": [ LogEntry ],          // 最近 50 条
  "stats": {
    "totalTasks": 3,
    "enabledTasks": 2,
    "totalTemplates": 18,        // 内置模板（当前版本可用）+ 我的模板（含导入），旧 settings 模板先迁移再计数
    "builtinTemplates": 17,
    "myTemplates": 1,
    "totalMonitors": 0,
    "enabledMonitors": 0,
    "monitorLimit": 10,
    "nextRunAt": 1761234567890,  // epoch 毫秒；无任务时为 null
    "lastRunAt": 1761234000000
  },
  "now": 1761234567890,          // 服务器当前 epoch 毫秒，前端据此校正时钟
  "events": {                    // 埋点计数（只统计次数/时间，不采集内容）
    "firstLoginAt": 1761000000000,
    "tasksCreated": { "ui": 3, "trigger": 1 },
    "runs": { "ok": 42, "fail": 3 },
    "failureHandled": 1,
    "trend": [ { "date": "10-24", "ok": 5, "fail": 0 } ] // 最近 7 天
  },
  "notifyCatalog": [ { "id": "run_failed", "label": "执行失败", "hint": "…", "throttled": true } ],
  "runtime": {
    "build": { "version": "0.19.2", "buildId": "…", "commit": "e0d50af" },
    "storage": { "bytes": 106496, "limitBytes": 10737418240, "percent": 0 },
    "colo": "SJC",
    "locationHint": null,
    "nextPollAt": 1761234567890,
    "lastPollAt": 1761234500000,
    "lastTriggerEvent": { "at": 1761234500000, "ok": true, "message": "触发器命令：列表", "detail": "…（历史 hash 已擦除）" },
    "pollSeconds": 60
  }
}
```

### Task

```jsonc
{
  "id": 1,
  "name": "xx bot 签到",
  "nameAuto": true,                 // 任务名是否由系统自动生成（false = 用户起的，不允许被目标补全改名）
  "enabled": true,
  "target": {
    "kind": "user",                 // user | chat | channel
    "id": "123456789",
    "title": "示例机器人",           // Telegram 里显示的群名/机器人名
    "username": "example_bot",
    "accessHash": "…",              // 仅导出/内部使用；/api/state、/tasks 响应、/trigger/parse、/resolve 与日志接口都会剥离
    "threadId": 12,                 // 可选：该目标的话题 id（优先于任务级 threadId）
    "peerKind": "bot"               // bot | user | group | channel（执行时补全）
  },
  "targets": [ /* 可选：多目标，第一项与 target 相同，最多 8 个 */ ],
  "group": "日常签到",        // 可选：任务分组（≤20 字，空 = 未分组）
  "threadId": null,                 // 群组话题 id
  "schedule": {
    "kind": "daily",                // daily | window | interval | once
    "time": "09:30",                // daily/once 用；window 用窗口起点
    "windowEnd": "10:30",           // window 用
    "intervalMinutes": 120,         // interval 用（1–10080）
    "jitterSeconds": 0              // 执行前随机延迟（0–3600）
  },
  "steps": [ Step ],
  "successKeywords": ["签到成功", "已签到"],
  "timeoutSeconds": 30,             // 5–90
  "stepDelaySeconds": 3,            // 每个动作之间默认等 3 秒（0 = 不等）
  "deleteAfterSeconds": 0,          // >0 表示发送后 N 秒删除自己发的消息（0–3600）
  "cleanupPrevious": false,         // 每次执行前删掉上一次自己发的消息
  "autoRetry": false,               // 旧开关：定时执行失败后立刻再跑一次；仅由服务端在没有显式 retryPolicy 时迁移为 { maxAttempts:2, backoffMinutes:[0], retryOn:["any"], allowSideEffectRetry:true }
  "retryPolicy": {                  // 可选：智能重试策略（总尝试次数含首次，1–10）
    "maxAttempts": 3,               // 含首次执行；2 = 首次失败后重试 1 次
    "backoffMinutes": [5, 15, 45],  // 非负分钟数（0–1440，≤10 项）；按 retry_attempt 取值，不足时用最后一项；0 = 同轮调度内立即重跑
    "retryOn": ["timeout", "no-reply", "button-missing", "busy"],  // timeout | no-reply | button-missing | busy | rejected | auth | config | any
    "allowSideEffectRetry": false   // 是否允许已产生副作用的失败自动重试（默认 false；旧 autoRetry 迁移时置 true，显式开启存在重复副作用风险）
  },
  "retryAt": null,                  // 运行态：待重试时间（独立于 nextRunAt，不随导出/导入）
  "retryAttempt": 0,                // 运行态：当前重试链已安排的重试次数（终态/成功归零）
  "retryDay": null,                 // 运行态：每日重试计数对应的本地日（yyyy-mm-dd）
  "retryCountDay": 0,               // 运行态：当日已发起重试次数（跨日或成功归零；上限 5）
  "extractRules": [                // 可选：回复数据提取规则（最多 8 条，名称唯一）
    {
      "id": "r_score",             // 规则 id（服务端/编辑器生成，缺省按位置补）
      "name": "积分",              // ≤40 字，同一任务内唯一
      "kind": "number",            // number | text
      "pattern": "当前积分[：:]\\s*([\\d,]+)",  // ≤200 字，可编译且通过安全子集校验
      "aggregate": "sum",          // 统计方式（数字规则）：total 取最新值（默认，如剩余次数）| sum 累计求和（如每次 +1 积分）；文本规则忽略；不写入 DSL，随 JSON 导出/导入与模板携带
      "thresholdBasis": "day",     // 阈值告警依据（仅 aggregate=sum 的数字规则）：single 本次提取值（默认）| day 按设置时区当前统计日的任务+目标+规则当日累计值；不写入 DSL
      "unit": "分",                // 附属配置（≤10 字，不写入 DSL，随 JSON 导出）
      "alert": {                   // 附属配置（不写入 DSL）
        "onChange": true,          // 值变化通知
        "thresholdAbove": null,    // 高于阈值告警（数字）
        "thresholdBelow": null,    // 低于阈值告警（数字）
        "deltaAtLeast": 100        // 变化告警的最小幅度（数字，可为 null）
      }
    }
  ],
  "nextRunAt": 1761234567000,   // epoch 毫秒
  "lastRunAt": 1761234000000,   // epoch 毫秒
  "lastResult": "ok",               // ok | fail | null
  "lastRunSource": "auto",          // auto | manual | null（手动执行不吃当天定时名额）
  "failStreak": 0,                  // 连续失败次数（成功清零；到 3 自动停用）
  "lastMessage": "签到成功",
  "lastDetail": "· 步骤1 发送「/start」\n· 步骤2 点击「个人资料」…",   // 最近一次运行的逐步日志
  "source": "ui",                   // ui | trigger
  "createdAt": 1761200000000,   // epoch 毫秒
  "updatedAt": 1761200000000    // epoch 毫秒
}
```

### Step

```jsonc
{ "type": "text",   "text": "签到" }                    // 发送文本
{ "type": "random", "options": ["早安", "晚上好"] }      // 随机挑一条发送
{ "type": "click",  "text": "立即签到" }                 // 按文本点按钮
{ "type": "click",  "row": 0, "column": 1 }             // 按行列点按钮（0 基，0–99）
{ "type": "number", "value": "1" }                      // 直接发送数字（数字键盘类 bot）
{ "type": "wait",   "seconds": 3 }                      // 等待 N 秒
{ "type": "branch",                                      // 条件步骤（单任务最多 5 个，不嵌套）
  "when": { "contains": "已签到" },                      // contains | notContains | regex | buttonExists（有且只有一个）
  "then": { "action": "stop-ok" }                        // stop-ok | stop-fail | click | send | retry-task | skip-next
}                                                        // click / send 复用 text（click 还可用 row/column）
```

### 条件分支与智能重试

- 条件步骤看「上一步回复 + 当前按钮」：`contains` / `notContains` / `regex` 检查上一步回复，`buttonExists` 检查当前按钮文本；没有上一步回复时文本条件按不命中处理并记日志。`regex` 与提取规则共用安全子集校验（≤200 字符、禁止反向引用/嵌套量词），但不要求捕获组。动作：`stop-ok` 立刻判成功、`stop-fail` 立刻判失败、`click` 点按钮后继续（支持 `text` 或行列 `row`/`column`）、`send` 发文本后继续、`retry-task` 结束本次并按重试策略稍后重跑、`skip-next` 跳过下一步。收尾按实际执行的最后一步/最后动作判断等待策略与回复归属。
- 执行器失败出口返回结构化 `failureKind`（`timeout` / `no-reply` / `button-missing` / `busy` / `rejected` / `auth` / `config`）与 `sideEffect`：发起不可逆发送/点击 RPC 前保守标记 `sideEffect=true`（客户端超时/断线抛错时仍视为可能已产生副作用），只有确定未执行的预检查错误保持 `false`；重试策略只依赖结构化字段，不匹配中文文案。多目标逐个记录结果，已有目标成功时不整任务重试；被 tick 截止时间截断的未执行目标生成 `failureKind: "timeout"` 的合成结果并在消息/详情/日志中记录跳过数量。步骤失败时仍扫描最后一个动作之后的回复（含原地编辑与 callback 文本），命中成功关键词只设置 `successGuard` 不改判成功。自动重试仅对无副作用失败生效，已产生副作用默认不重试，除非存在 `branch stop-ok`、配置了成功关键词、`retryPolicy.allowSideEffectRetry === true` 或 `branch retry-task`；旧 `autoRetry` 开关由服务端迁移为 `allowSideEffectRetry: true` 以保持历史行为，客户端不能通过伪造来源字段绕过；命中成功关键词或 `stop-ok` 不再重试。
- 重试调度使用 `tasks.retry_policy / retry_at / retry_attempt / retry_day / retry_count_day` 独立列，不覆盖 `next_run_at`：`dueTasks` 排除 `retry_at IS NOT NULL`，`dueRetries` 独立查询并按任务 id 取并集去重；到期重试跳过 `already-ran-today` / `too-soon` 但仍检查任务启用、账号会话与时间预算。中间重试不调 `recordRun`、不推进 `next_run_at`、不计 `failStreak`、不推送 `run_failed`、不提前停用 once 任务；只在终态（成功 / 不可重试 / 次数耗尽 / 每日上限）推进一次原调度。成功清空重试状态与 `failStreak`；终态失败清 `retry_at`、重置 `retry_attempt` 并保留当日计数。连接/会话不可用导致未尝试的重试只顺延 `retry_at`（不消耗 `retry_attempt` 与每日计数），避免过期 `retry_at` 造成 alarm 风暴。每个本地日最多发起 5 次重试（跨日归零），退避 0 的任务在本轮 tick 内显式再跑一次（每任务每轮最多一次，受链式重试耗时上限与 tick 预算约束，预算不足留给 alarm）。手动执行不读取也不新建重试链，手动成功会清掉残留 `retry_at`。
- DSL：条件 `if:contains="文本"` / `if:not="文本"` / `if:regex="正则"` / `if:button="按钮文本"`，后跟动作 `stop-ok` / `stop-fail` / `btn:"按钮"` / `say:"文本"` / `retry` / `skip`（`btn:"0,1"` 是按钮文本，未加引号的 `btn:0,1` 才是行列坐标）；重试 `#retry:<次数>@<退避分钟列表>[:<retryOn 列表>][:allow-side-effect]`，省略 `retryOn` 表示 `timeout,no-reply,button-missing,busy`，支持 `any`；开启允许副作用重试时输出 `:allow-side-effect`（且显式列出 retryOn，无歧义往返）。旧 `autoRetry=true` 输出 `#retry:2@0:any:allow-side-effect` 保持行为不丢失。
- 任务指纹覆盖目标/话题、调度、步骤与归一化后的重试策略（含 `allowSideEffectRetry`）：旧 `autoRetry` 迁移出的等价策略同样参与，只有行为相同的核心配置才判重复；`extractRules` 不参与指纹，同一目标/调度/步骤即使提取规则不同也视为同一任务，避免重复执行。

### LogEntry

```jsonc
{
  "id": 12,
  "taskId": 1,
  "taskName": "xx bot 签到",
  "at": 1761234000000,          // epoch 毫秒
  "ok": true,
  "level": "info",             // info | warn | error
  "message": "签到成功",
  "detail": "…多行细节，可为 null",
  "source": "auto",            // auto | manual | trigger | system | webhook | monitor（老日志可能为 null）
  "durationMs": 12345          // 执行耗时（毫秒），只有执行类日志有
}
```

## 任务管理

| 方法 | 路径 | 请求体 | 响应 |
| --- | --- | --- | --- |
| POST | `/api/tasks` | Task（无 id） | `{ task }` |
| PATCH | `/api/tasks/:id` | 任意 Task 字段子集 | `{ task }` |
| DELETE | `/api/tasks/:id` | – | `{ ok: true }` |
| POST | `/api/tasks/:id/run` | – | `{ ok: boolean, log: LogEntry }`；任务正在执行时返回 409 |
| GET | `/api/tasks/:id/live` | – | 实时执行状态：`{ taskId, taskName, startedAt, finishedAt, running, ok, message, events: [{ at, level, message }] }` |
| GET | `/api/tasks/:id/command` | – | `{ command: string, hint: string \| null }`（把这个任务转成指令文本；含统计方式/单位/告警等附属配置时 `hint` 提示改用导出） |
| POST | `/api/tasks/:id/clone` | – | `{ task }`（复制一份，名字加「副本」、默认停用） |
| POST | `/api/tasks/batch-update` | `{ ids: number[], enabled?: boolean, group?: string }` | `{ ok, updated }`（一次改多个任务的启停/分组） |
| POST | `/api/tasks/delete-batch` | `{ ids: number[] }`（最多 200 个） | `{ ok: true, deleted: number }` |
| POST | `/api/tasks/group-rename` | `{ from: string, to: string }`（`from` 为空 = 未分组） | `{ ok, updated, from, to }` |
| GET | `/api/tasks/export` | `group`（可选：分组名；`__ungrouped` = 未分组；不传 = 全部） | `{ format, version, exportedAt, tasks: TaskInput[] }`（去掉运行态字段，可备份/迁移） |
| POST | `/api/tasks/import` | `{ tasks: TaskInput[], group?: string }`（`group` = 没分组的任务落到哪个分组） | `{ ok, created, ids, updated, updatedIds, skipped: [{name, reason}] }`（重复任务默认跳过；带 `extractRules` 的重复条目更新已有规则） |
| POST | `/api/tasks/run-all?limit=8&after=0&group=名称` | –（`__ungrouped` = 只跑未分组；`after` = 已执行到的任务 id，keyset 续跑游标） | `{ ok, logs, processed, remaining, nextCursor, nextOffset }`（分批执行，前端按 `nextCursor` 续跑；`nextOffset` 为兼容字段，值等于 `nextCursor`） |
| GET | `/api/tasks/:id/logs?limit=20&before=<id>` | – | `{ logs: [LogEntry] }` |

`run-all` 的旧游标参数 `offset=0` 仍等价于从头开始；`offset>0` 会返回 400
「接口已更新，请刷新页面后重试」，防止已打开的旧页面重复执行同一批任务。

`/api/tasks/import` 命中重复任务（同名称 + 同目标/调度/步骤/重试策略）时：条目显式携带 `extractRules`
（字段存在）会经 `normalizeTaskInput` / `updateTask` 校验后更新已有任务的提取规则，计入 `updated` / `updatedIds`；
不带 `extractRules` 的重复条目保持跳过且不清空原规则；校验失败的条目进入 `skipped`。普通 `POST /api/tasks`
和触发器建任务遇到重复仍返回 409，不会更新已有任务。

### 实时执行日志

`POST /api/tasks/:id/run` 启动执行后，`GET /api/tasks/:id/live` 返回当前进度：

- `running`：是否仍在执行；
- `events`：按时间排列的步骤输出（`info` / `warn` / `error`），最多保留 200 条；
- `ok` / `message`：执行结束后的最终结果；
- 执行结束后状态保留 5 分钟；实例被回收时状态标记为「执行中断」。

## 日志

| 方法 | 路径 | 响应 |
| --- | --- | --- |
| GET | `/api/logs?page=1&pageSize=20&level=ok\|fail&taskId=<id>&q=<关键字>&sinceHours=24` | `{ logs: [LogEntry], total, page, pageSize, pages }` |
| POST | `/api/logs/clear` | `{ ok: true }` |
| POST | `/api/notify/test` | `{ notifyWebhookToken?, notifyWebhook?, notifyWebhookKind?, notifyWebhookSecret?, notifyEvents? }`（可选 overlay，用于测未保存的表单值） → `{ ok, result: { telegram, webhook } }` |
| POST | `/api/events` | `{ name: "failure_handled" \| "template_used" \| "command_copied" }` → `{ ok: true }`（白名单） |

日志用**页码分页**：`page`（从 1 开始，越界会自动收敛到最后一页）+ `pageSize`（1–100，默认 20），
响应带 `total` / `pages` 供前端渲染翻页条（`第 3 / 6 页 · 共 115 条`）。
也仍支持旧的游标参数 `before`（配合 `pageSize` 取更早的一页），返回 `nextBefore`。

`total` 是**当前筛选条件下**的总条数。

筛选参数：`level`（ok / fail / info…）、`taskId`（某个任务）、`q`（在 message / task_name 里模糊搜索，
LIKE 通配符已转义）、`sinceHours`（只看最近 N 小时）。`limit` 是 `pageSize` 的别名。服务端只保留最近 2000 条。

## 设置

| 方法 | 路径 | 请求体 | 响应 |
| --- | --- | --- | --- |
| POST | `/api/settings` | `Partial<Settings>` + 清除标志 | `{ settings }`（统一脱敏） |

清除/特殊字段（不进 `Settings` 本体）：

```jsonc
{
  "notifyWebhookToken": "机器人 Token",   // 固定渠道用；空值或含 **** 表示不修改
  "clearNotifyWebhook": true,            // 清空 Webhook 地址
  "clearNotifyWebhookSecret": true,      // 清空钉钉加签密钥
  "clearAdminUserId": true,              // 清空管理员 ID，并停止自动回填
  "clearTurnstileSecret": true           // 清空 Turnstile Secret
}
```

敏感字段（Turnstile Secret、钉钉加签密钥）永远不回传，只返回 `*Configured: boolean`；
Webhook 地址与管理员 ID 返回脱敏值，留空保存表示不修改。

## 入站 Webhook

外部系统用已登录的 Telegram 账号往预设目标发消息。通道绑定目标、模板、限额与可选 HMAC 密钥；
token 只在创建 / 轮换时返回一次，服务端只存 SHA-256 哈希，所有接口回传的 `target` 都剥离了 `accessHash`，
`tokenHash` 与 HMAC 密钥永不回传。

### 管理接口（登录态）

| 方法 | 路径 | 请求体 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/hooks` | – | `{ channels: [HookChannel & { todayAccepted, lastDelivery }] }` |
| POST | `/api/hooks` | `{ name, target, threadId?, template?, enabled?, ratePerMinute?, ratePerDay?, hmacSecret? }` | `{ channel, token }`（`token` 只返回这一次；字段类型不符返回 400） |
| GET | `/api/hooks/:id` | – | `{ channel, deliveries: [HookDelivery] }`（最近 20 条） |
| PATCH / PUT | `/api/hooks/:id` | 白名单字段子集：`name / target / threadId / template / enabled / ratePerMinute / ratePerDay` | `{ channel }`（不可写 `token_hash` / `hmac_secret`；目标身份未变时保留服务端 `accessHash` 等隐藏字段，身份变化才重新解析） |
| DELETE | `/api/hooks/:id` | – | `{ ok: true }`（级联删除该通道的 `hook_queue` 与限流 / 去重 kv） |
| POST | `/api/hooks/:id/rotate` | – | `{ channel, token }`（旧 token 立即失效） |
| POST | `/api/hooks/:id/test` | – | `{ ok: true }`（同步发一条测试消息到通道目标） |

```jsonc
// HookChannel
{
  "id": "ch_0123456789abcdef",
  "name": "CI 报警",
  "target": { "kind": "channel", "id": "-1001234567890", "title": "运维群", "username": "example_group" },
  "threadId": null,
  "template": "🚨 {{title}}\n{{body}}",
  "enabled": true,
  "ratePerMinute": 10,          // 1–60
  "ratePerDay": 200,            // 1–1000
  "createdAt": 1761200000000,
  "lastUsedAt": null,
  "hmacSecretConfigured": false,
  "todayAccepted": 0,           // 列表/详情附带：本地日已受理（入队）条数，与每日限额口径一致
  "lastDelivery": {             // 列表附带；没有投递时为 null
    "id": 1, "status": "pending", "attempts": 0,
    "nextAttemptAt": 1761200000000, "createdAt": 1761200000000,
    "sentAt": null, "error": null, "preview": "🚨 构建失败…"
  }
}
```

### 入站投递（token 认证，不走登录）

```
POST /api/hook/:channelId
Authorization: Bearer <token>        // 兼容 X-Hook-Token
Idempotency-Key: <可选；≤128 字符>   // HMAC 模式下必填
X-Hook-Timestamp: <epoch 毫秒或秒>   // HMAC 模式下必填，允许 ±5 分钟
X-Hook-Signature: sha256=<hex>       // 通道配置了 HMAC 密钥时必填
Content-Type: application/json       // 或 text/plain（正文作为 body）
```

请求体上限 16 KB，仅允许 POST。Worker 层在登录校验之前放行精确匹配 `^/api/hook/[A-Za-z0-9_-]+$` 的路径：
不走 Cookie / Origin 校验，只做方法检查、体积上限、`no-store`，用独立转发函数以原始字节 body 转发
（不解码重编码，供 HMAC 校验），仅透传白名单请求头 `content-type`、`authorization`、`x-hook-token`、
`idempotency-key`、`x-hook-signature`、`x-hook-timestamp`、`x-cf-colo`；token 与 HMAC 校验在 DO 内串行完成。
无效 token / 签名按来源 IP 单独限速（30 次/分钟），超限返回 429 + `Retry-After`。

HMAC 签名串：`<X-Hook-Timestamp>\n<Idempotency-Key>\n` + 原始请求体字节，使用 HMAC-SHA256 计算小写十六进制，
放在 `X-Hook-Signature: sha256=<hex>`。时间戳超出 ±5 分钟、缺少 `Idempotency-Key` / `X-Hook-Timestamp`
或签名不匹配都会被拒绝。

JSON 字段：`{ "title"?: string, "body"?: string, "url"?: string }`。
模板占位符 `{{title}}` / `{{body}}` / `{{url}}` 只做纯文本替换（不解析 Markdown / HTML）；模板留空直接发 `body`；
渲染后超过 4000 字符会截断并标注。占位符未提供时替换为空字符串。

| 情况 | 状态码 | 响应 |
| --- | --- | --- |
| 已入队 | 202 | `{ id, queued: true }` |
| 幂等键重复且内容哈希相同 / 同内容 60 秒内重复（仅 `pending` / `sent` 记录参与去重，`failed` 不阻止重试入队） | 200 | `{ id, duplicated: true }` |
| 同一通道同一幂等键但内容哈希不同 | 409 | `{ error }` |
| token 错误 / 通道不存在 / HMAC 时间戳或签名校验失败 | 401 | `{ error }` |
| 通道停用 | 403 | `{ error }` |
| 超限流（单通道分钟/天、全局每天 500、无效鉴权每 IP 每分钟 30 次） | 429 | `{ error }` + `Retry-After`（秒） |
| 请求体过大 / 格式错误（含 HMAC 缺少幂等键或时间戳） | 413 / 400 | `{ error }` |
| 非 POST | 405 | `{ error }` + `Allow: POST` |

投递语义：入队后立即唤醒 alarm，下一轮 tick 复用共享连接消费队列（每轮最多 20 条，且受单轮 tick
约 20 秒总预算约束，有其他到期工作时给任务/轮询预留时间；到点即停，未发项保持 `pending` 留给下一轮 alarm）；
连接/会话不可用（含未登录、凭证失效、鉴权失败）按 1 / 5 / 15 分钟退避、最多重试 3 次；
调用前预算不足保持 `pending`，已启动 RPC 超时按可重试失败退避；业务错误不重试并标记 `failed`。
消息实际发出后若 DO 被驱逐导致状态未回填，重试可能重复投递（at-least-once，幂等键只保证客户端重试不重发）。
成功 / 最终失败的投递写 `source: "webhook"` 日志；已发送 / 失败记录保留 7 天，tick 每次分批清理（单批 ≤200 行）。

> 走 `*.workers.dev` 时只放行精确匹配 `^/api/hook/[A-Za-z0-9_-]+$` 的路径，其余路径（含 `/api/hook/`、子路径、管理界面、静态资源、`/api/version`、其他 `/api/*`）一律 403；管理界面登录与版本检查请使用自定义域名。
> 域名挂了 Cloudflare Access 时需为 `/api/hook/*` 添加 Bypass 策略。

## 回复数据提取与指标

任务执行完成后，服务端按 `extractRules` 在本次所有回复全文（`ExecuteOutcome.replies[]`）中**从后往前**
找第一处命中，捕获组 1 为值；数字规则去掉千分位并支持小数/负数。提取过程与结果（命中片段、提取值、失败原因、
告警触发与通知状态）并入本次任务执行日志的 `detail`（`▶ 数据提取` 段，多目标带目标前缀），不单独写系统日志；
累计求和（`sum`）规则默认展示累计总数并注明本次增量；`total` / 文本规则保持单次值；
提取失败不影响任务成败。
指标按 `(taskId, targetKey, ruleId)` 记录，多目标任务按目标身份 key 分别记录，原始点保留 400 天，
tick 每轮分批清理（单批 ≤200 行）；删除任务时级联删除其指标。

| 方法 | 路径 | 请求体 / 参数 | 响应 |
| --- | --- | --- | --- |
| POST | `/api/extract/test` | `{ pattern, kind: "number" \| "text", input }`（`input` 截断 4000 字符） | `{ ok, matched, raw, valueNum, valueText, error, elapsedMs, truncated }`；正则不合法/高危结构返回 400 `{ error }` |
| GET | `/api/metrics?taskId=&targetKey=&ruleId=&days=30` | `days` 1–365，默认 30 | `{ taskId, targetKey, ruleId, days, groups: [{ taskId, taskName, targetKey, targetLabel, ruleId, ruleName, kind, aggregate, unit, series, latest, dayChange, weekChange }], series, latest, dayChange, weekChange }`；`aggregate` 为统计方式（`total` 取最新值 / `sum` 累计求和，文本与老数据默认 `total`）；按目标 + 规则分组，`latest/dayChange/weekChange` 仅在只有一个分组时有值；返回区间内全部数据点，不受 5000 点上限截断 |
| GET | `/api/metrics/overview` | – | `{ cards: MetricOverviewCard[] }`（服务端聚合：名称、当前值、`aggregate` 统计方式、较昨日/较上周变化、迷你趋势序列）；累计求和（`sum`）规则的 `latest` / `series` 默认返回累计口径（全部保留点累计总数；趋势线截至最新点的累计），`dayChange` / `weekChange` 为累计差值（24 小时 / 7 天内新增，无参考点时为 null）；`/api/state` 的 `metrics` 字段也提供同一份数据 |

正则校验（保存任务与试算共用）：pattern ≤200 字符、可编译、必须包含至少一个捕获组（捕获组 1 为值，非捕获组 / 环视 / 转义括号不计入）、不允许换行/控制字符；拒绝反向引用（`\1`、`\k<...>`）、嵌套量词与重复的交替分组（如 `(a+)+`、`(a*)*`、`(a|aa)+`、`(a+){1,20}`、`((a|aa))+`）以及相邻重叠的无限量词（如 `a*a*`、`.*.*`，含被零宽结构 / 空分组 / 可空分组隔开，且会传播可空分组内部的无限量词）。`POST /api/extract/test` 的 `kind` 默认 `number`。

告警事件 `metric_changed` / `metric_threshold` 走现有通知管线，默认关闭；同一任务同一规则共用 1 小时节流桶（`notify:metric_alert:task:<id>:rule:<ruleId>:at`），单次判定优先已订阅的阈值告警；阈值事件未订阅时回退到已订阅的变化告警，不同规则互不压制。`alert` 同时配置上下限时必须 `thresholdBelow < thresholdAbove`。`aggregate`（统计方式：`total` 取最新值 / `sum` 累计求和）与 `unit`、`alert` 属于附属配置，不写入指令 DSL，以 JSON 导出/导入为准。日报/周报中 `total` 规则取区间内最新值；`sum` 规则按「任务 + 目标 + 规则」对区间内数值点求和，并同时展示全部保留点累计总数与按 `Settings.timezone` 本地日计算的今日新增（日报：``任务（#ID）· 规则： X 分 `+Y` ``；周报：``任务（#ID）· 规则： X 分 本周 +Y 分 今日 `+Z`（上周 …）``，无上周数据时省略括号；今日新增带正负号、不重复带单位，0 写 `+0`、负数写 `-5`。行内代码按渠道渲染：钉钉用加粗，企微 / 飞书 / Bark / Server酱 / PushPlus 保留反引号，Telegram 与通用 JSON 纯文本去掉反引号）；周报「涉及 N 条规则」按 `taskId + ruleId` 去重。`sum` 规则的指标告警（`metric_changed` / `metric_threshold`）通知同时附带 `累计总数` 与 `今日新增`（`thresholdBasis: "day"` 时当日累计与今日新增同值，只保留当日累计一条）。阈值告警默认按本次提取值判定，`thresholdBasis: "day"`（仅累计求和数字规则可用）时按 `Settings.timezone` 本地日的该任务+目标+规则当日累计值（含本次）判定，告警正文与日志标注「当日累计」或「本次提取」；变化告警始终按单次提取值判定。

监控命中通知事件 `monitor_hit` 走同一管线（默认开启、可关、1 小时节流），主体键为 `monitor:<id>`，节流键 `notify:monitor_hit:monitor:<id>:at`；自动暂停通知带 `force` 不受节流窗口压制。

## 任务模板库

模板是**纯数据**（无脚本字段），格式为 `cf-tg-checkin/template@1`。顶层、`task`、步骤、提取规则、重试策略、
变量全部走字段白名单；`task` 必须通过 `normalizeTaskInput`（条件步骤 / 提取规则 / 重试策略 /
安全正则校验）与 `taskToCommand` ↔ `parseTrigger` 往返校验，非法条目会被拒绝并报告原因。
`minAppVersion` 用 `backend/util/version.ts` 与当前构建版本比较；内置模板只读。

| 方法 | 路径 | 请求体 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/templates/catalog` | – | `{ templates: PublicTemplate[] }`（内置目录，`source: "builtin"`，全部占位符示例） |
| GET | `/api/templates` | – | `{ templates: PublicTemplate[], limit: 50 }`（我的模板：`source: "mine" \| "import"`） |
| POST | `/api/templates` | 单个模板包 / `{ template }` → 存为我的模板；`{ text: string }` → 按原始 JSON 文本确认导入（紧凑序列化 ≤64 KB）；`{ templates: TemplatePackage[] }` → 批量确认导入（上限 50 条） | 单个：`{ template }`；导入：`{ created: [{id, name}], skipped: [{id?, name?, reason}], templates }` |
| GET | `/api/templates/:id` | – | `{ template }`（先查我的模板，再查内置目录；不存在 404） |
| PATCH / PUT | `/api/templates/:id` | 模板包全文（或 `{ template }`，body.id 必须与路径一致） | `{ template }`；内置模板只读返回 400 |
| DELETE | `/api/templates/:id` | – | `{ ok: true }`；内置模板只读返回 400 |
| POST | `/api/templates/from-task` | `{ taskId, name?, description?, author?, category?, tags?, variables? }` | `{ template, warnings }`（只预览/可导出，不落库；已脱敏） |
| POST | `/api/templates/import` | `{ text: string }`（文件原文，仅 JSON、压缩后 ≤64 KB、条目 ≤50） | `{ items: [{ index, ok, template?, exists?, warnings? } \| { index, ok: false, name?, error }], validCount, invalidCount }`（只预览不落库；压缩后超 64 KB 返回 413） |
| POST | `/api/templates/apply` | `{ id, source?: "builtin" \| "mine" \| "import", variables?: Record<string, string> }` | `{ task: TaskInput 草稿, targetHint, variables, warnings }`；缺变量 / 版本不满足 / 校验失败返回 400 |
| POST | `/api/templates/copy` | `{ id }`（内置模板 id） | `{ template }`（复制为我的模板，自动生成不冲突的新 id） |

确认导入推荐使用 `{ text }` 原始文本（服务端重新校验后落库），避免 50 个模板规范化后请求体膨胀；
`{ templates }` 仍保留给已有调用方。

模板包格式：

```jsonc
{
  "schema": "cf-tg-checkin/template@1",
  "id": "example-bot-checkin",          // 2–48 位小写字母/数字/-/_，与内置/已存模板不冲突，不使用保留名 catalog/import/apply/from-task/copy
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
    "targetHint": "@example_bot",       // 只允许 @username 或留空；数字目标 ID 不落模板
    "schedule": { "kind": "daily", "time": "{{time}}" },
    "steps": [],
    "successKeywords": ["签到成功", "已签到"],
    "extractRules": [],
    "retryPolicy": { "maxAttempts": 3, "backoffMinutes": [5, 15, 45], "retryOn": ["timeout"], "allowSideEffectRetry": false }
  }
}
```

- 变量：`{{key}}` 可在任务字段中引用，必须先在 `variables` 声明；套用时按「传入值 → 默认值 → 报错」解析：
  没有默认值的必填变量拒绝空串或纯空白；有默认值的变量留空时回落默认值；替换后仍残留 `{{...}}`
  （含变量值里嵌套占位符）会报错。任务文本里的字面 `{{` 用 `\{{` 转义，套用时还原成字面 `{{`。
  校验缺省变量时按字段上下文给安全样例（目标按占位符前是否已有 `@` 选 `example_bot` 或 `@example_bot`、
  时间恒为 `09:30`、正则按字段类型），不根据变量 key / 标签猜类型；还原后的模板 + 默认值会执行与套用相同的校验。
  占位符还原只对提取规则 `pattern` 字段去掉校验时临时添加的捕获组括号，普通文本与任务名里的 `({{x}})` 原样保留；
  规范化/裁剪前后逐个变量比较占位符出现次数，字段超长或类型收敛导致占位符丢失时直接拒绝模板。
  内置模板 `minAppVersion` 按所用能力标注（基础 0.24.0、提取规则 0.25.0、条件分支/重试策略 0.26.0）。
- 话题：`task.threadId` 表示目标话题（目标级 `target.threadId` 优先于任务级 `threadId`）；
  `from-task` 导出 `target.threadId ?? task.threadId`，`apply` 草稿把话题写入 `target.threadId`
  并清掉隐藏的顶层值，编辑器以 `@目标#话题` 展示并保留。
- 脱敏：`/api/templates/from-task` 只从任务白名单字段生成模板，剥离 `accessHash`、数字目标 ID
  （无 username 时省略并给出提示）、手机号（含 +86/空格/连字符）、JSON 与键值对形式的
  token / apiHash / api_hash / 密码 / 密钥赋值、Bearer / 常见密钥前缀、日志与指标数据、运行态字段；
  变量标签/默认值/说明与标签同样脱敏；提取正则或条件正则里包含敏感内容时无法安全擦除，直接拒绝导出并说明字段位置。
  脱敏只对已声明变量占位符整体豁免（`token={{token}}` 保持占位符原样，变量不悬空）；
  其他字面花括号（`{{123}}`、已转义 `\{{...}}`、未声明花括号）仍脱敏括号内与上下文内容
  （如 `apiHash={{密钥}}` 擦除为 `apiHash=***`、`联系 {{13800138000}}` 变为 `联系 {{***}}`），
  导出时再按模板规则转义花括号。前端在保存/导出前展示最终 JSON。
- 旧版兼容：`Settings.templates` 首次读取时逐条迁移到 `templates` 表（最多 50；指令经 `parseTrigger`
  解析为模板包，坏指令退化为文本任务，字面 `{{...}}` 转义保存）。成功迁移的条目立即从旧列表移除；
  转换/保存失败或达到上限的条目保留在旧字段里等待下次重试；kv 映射命中时无条件跳过（即使模板后来被删除也不重建）。
  全部完成后才打迁移完成标记。`POST /api/settings` 传 `templates` 时按 ID 增量合并：已有同 ID 的模板保留完整包
  （变量、提取规则附属字段、来源、时间戳），仅清理确认缺失的旧式来源条目，`source: "import"` 与现代模板不受影响；
  `templates` 非数组返回 400。`/api/state` / `/api/settings` 的 `settings.templates` 是「我的模板」兼容输出
  （不截断名称/指令、不包含导入模板），不能作为无损写回来源。所有接口响应带 `cache-control: no-store`。

## 关键词监控转发

监控频道或群组里的关键词/正则，命中后优先用原生 `messages.forwardMessages` 转发到收藏夹或指定会话；
来源禁止转发时降级为复制文本 + 原消息链接。所有接口需要登录 Cookie，响应 `cache-control: no-store`，
`source` 与 `forwardTo` 都经 `redactTarget()` 剥离 `accessHash`；错误统一 `publicError()`。

### 管理接口

| 方法 | 路径 | 请求体 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/monitors` | – | `{ monitors: Monitor[], limit: 10 }` |
| POST | `/api/monitors` | MonitorInput | `{ monitor: Monitor }`；超过 10 个或校验失败返回 400 |
| GET | `/api/monitors/:id` | – | `{ monitor: Monitor }` |
| PATCH / PUT | `/api/monitors/:id` | 白名单字段子集：`name / source / include / exclude / matchMode / useRegex / forwardTo / notify / pollMinutes / quietHours / dailyCap / enabled` | `{ monitor: Monitor }`；目标身份未变时保留服务端 `accessHash` 等隐藏元数据，身份变化才重新解析；未知字段忽略 |
| DELETE | `/api/monitors/:id` | – | `{ ok: true }`（级联删除 `monitor_hits` 与通知节流 kv） |
| POST | `/api/monitors/:id/run` | – | `{ ok: true, result: { processed, hits, forwarded, uncertain, baseline, paused, flooded }, monitor }`；停用或账号级 FloodWait 冷却中分别返回 400 / 429 + `Retry-After` |
| POST | `/api/monitors/test` | `{ source, include, exclude?, matchMode?, useRegex?, monitorId? }` | `{ ok: true, checked, matched, messages: [{ id, text, excerpt, own, matched, matchedTerms, at }] }`（取来源最近 50 条消息试匹配，只预览，不转发不落库）；账号级 FloodWait 冷却中返回 429 + `Retry-After` |
| GET | `/api/monitors/:id/hits?limit=50` | `limit` 1–200，默认 50 | `{ monitor, hits: [{ id, monitorId, sourceMsgId, generation, matched, matchedTerms, excerpt, status, forwarded, at, forwardedAt, source, link }] }`（`source` 是命中时的来源快照，已脱敏；`link` 按快照来源生成） |
| POST | `/api/monitors/:id/hits/:hitId/forward` | – | `{ ok, result, hit, monitor }`；仅 `uncertain` / `pending` 可手动转发；发送前用命中来源快照 + 当前 `forwardTo`/控制会话/当前账号重新做回环校验，冲突返回 409；与自动转发共用每日上限（`result.limitReached` 表示未发送），账号级 FloodWait 冷却中返回 429 |
| POST | `/api/monitors/:id/hits/:hitId/ignore` | – | `{ ok: true, hit }`；标记为已处理未转发（`confirmed` + `forwarded: false`） |

```jsonc
// Monitor（接口响应）
{
  "id": 1,
  "name": "优惠监控",
  "source": { "kind": "channel", "id": "@some_channel", "title": "示例频道" },
  "include": ["优惠", "限免"],
  "exclude": ["广告"],
  "matchMode": "any",              // any | all
  "useRegex": false,
  "forwardTo": "self",             // "self"（收藏夹）或 Target 对象
  "notify": true,
  "pollMinutes": 5,                // 1–60
  "quietHours": { "start": 0, "end": 8 }, // null 表示关闭；支持跨午夜（start > end）
  "dailyCap": 50,                  // 1–500
  "enabled": true,
  "baselinePending": false,
  "lastMessageId": 12345,
  "lastPollAt": 1761200000000,
  "nextPollAt": 1761200300000,
  "backoffUntil": null,
  "generation": 1,                 // 来源代次：来源修改时递增，去重按 (monitor_id, generation, source_msg_id)
  "createdAt": 1761200000000,
  "updatedAt": 1761200000000,
  "todayHits": 3                   // 本地日命中记录数（含静默时段/未转发）
}
```

校验与行为：

- 来源只允许 `kind: "channel" | "chat"`，拒绝私聊、收藏夹/当前账号、控制会话与转发目标自身；
  `forwardTo` 字符串先转为 Target 再走统一目标规范化，不能与来源相同，也不能是控制会话（转发到收藏夹 `self` 允许，
  且转发消息会登记为自身消息防回环）。创建/PATCH 的 HTTP 规范化阶段一律丢弃客户端传入的 `accessHash`，仅服务端解析结果
  或 PATCH 同身份继承的既有值会落库；同身份 PATCH 保留服务端规范数字 id / username 等元数据。解析出真实数字 id / username
  后再次做同一套身份校验；解析失败直接返回 400，不会静默保存未验证目标；每次轮询（含首次轮询建基线前）解析实体后校验
  来源必须是频道或群组并用规范身份重新做回环校验，失败自动停用；修改 `Settings.controlChat` 时也会复查现有监控并自动停用冲突项。
  编辑已有监控试运行且来源未改动时可省略 `source`，服务端按 `monitorId` 复用已保存来源（含 `accessHash`）。
- 关键词与排除词各最多 20 条、单条 ≤100 字符；`useRegex: true` 时复用提取规则的安全正则校验
  （拒绝反向引用、嵌套量词等病态结构，长度 ≤200），并明确拒绝 `/pattern/flags` 与 `/pattern/` 包裹写法
  （当前不建模正则 flags，请直接填写正则内容）；普通关键词匹配时规则与文本都做 Unicode NFKC 规范化（大小写不敏感），
  正则保留显式语义不做规范化。`pollMinutes` 1–60、`dailyCap` 1–500、
  `quietHours` 0–23 整数；校验失败返回 400 `{ error }`。
- 首次启用与停用后重新启用都置 `baselinePending: true` 并从当前最新消息建立基线，不回放历史/停用期间积压；
  重新启用时 `lastMessageId` 清空，`nextPollAt = now + pollMinutes 分钟`。停用/重新启用时旧 `pending` 命中会明确转为
  未转发终态（`confirmed` + `forwarded: false`），不会在重新启用后自动补发。新建/启用/更新后立即 `scheduleNextAlarm()`。
- 轮询使用 `messages.getHistory`（`minId = lastMessageId`、`offsetId` 从最新往回翻页，每页 50、单轮最多 10 页 = 500 条），
  结果按 id 升序处理本轮最多 50 条，逐条推进 `lastMessageId`，剩余留给下一轮；回看 500 条仍触不到游标时写 warn 日志
  「积压超过 500 条，仅处理最近 500 条」，把游标推进到最近 500 条窗口之前并明确跳过更早积压。
- 命中状态机：写入 `pending` → 转发前 `sending` → 成功 `confirmed`（`forwarded: true`）；
  崩溃遗留 `pending` 下一轮安全补发；`sending` 崩溃遗留标 `uncertain`（不自动重转，UI 可手动转发/忽略）。
  命中记录持久化命中时的来源快照（`source` / `source_username` / `source_id`），来源被修改后 pending 重试、手动转发与
  原消息链接仍使用快照来源；来源修改（即使是与启用/停用同次 PATCH）都会独立递增监控 `generation` 并重建基线，去重唯一索引为
  `(monitor_id, generation, source_msg_id)`（旧索引在迁移时重建），因此新来源的同消息 id 仍能正常命中；
  自己发送的消息（`out` / 发送者 id / 按账号命名空间隔离的来源会话维度自身消息登记）不命中；
  自身消息登记在登出/切换账号时清理，最后一个引用该来源的监控删除或改走时回收；编辑消息不重新判定。
  手动转发与自动补发发送前都会用命中来源快照 + 当前转发去向/控制会话/当前账号重新做回环校验（手动冲突返回 409，
  自动补发冲突转 `uncertain` 并写 warn 日志，不自动转发）。
- 旧库迁移：升级时为缺少来源快照的命中用升级前的 `monitor.source` 回填（含 link 所需 username/id）；
  无法确认来源的遗留 `pending` 转为 `uncertain`，不自动重试。
- 限额与风险：监控上限 10；每日转发上限按命中真正发送时的本地日统计（`forwarded_at`，历史 `at` 不参与），
  `claimMonitorForward` 在发送前原子占用当日名额，自动重试与手动转发共用同一入口，超限只记录不转发；
  1 小时内命中 >100 条自动暂停并通知（`monitor_hit`，`force` 不受节流压制）；静默时段（`Settings.timezone`）只记录不转发不通知；
  FloodWait 整轮跳过并写 `backoffUntil`，同时按 Telegram 账号命名空间写账号级监控冷却
  （`monitor:cooldownUntil:<accountId>`），冷却期间所有监控轮询、试运行、手动 `/run` 与手动转发都等待冷却结束
  （手动返回 429 + `Retry-After`）；冷却过期由调度按当前账号命名空间键清理，旧版无命名空间的
  `monitor:cooldownUntil` 键在启动/读取时迁移到当前账号命名空间；登出/切换账号清理对应账号的冷却与自身消息登记；`scheduleNextAlarm` 取 `next_poll_at`、
  `backoff_until` 与账号级冷却的较晚者。
- 监控轮询搭 tick 的同一次 `withClient`，在触发轮询之后、到期任务之前执行，使用 tick 全局预算
  （有到期任务时预留时间），到点即停，剩余条目/游标保持原位留给下一轮。
- 命中记录保留 30 天，tick 每次分批清理（单批 ≤200 行）；删除监控级联删除命中记录与
  `notify:monitor_hit:monitor:<id>:at` 节流键。日志 `source: "monitor"`。

## Telegram 账号

| 方法 | 路径 | 请求体 | 响应 |
| --- | --- | --- | --- |
| POST | `/api/account/send-code` | `{ apiId: number, apiHash: string, phone: string }` | `{ stage: "code" \| "password", hint?: string, dc?: number }` |
| POST | `/api/account/sign-in` | `{ code: string }` 或 `{ password: string }` | `{ ok: true, me }` / `{ stage: "password" }` |
| POST | `/api/account/logout` | – | `{ ok: true }` |
| POST | `/api/resolve` | `{ query: "@bot" \| "123456789" \| "bot 昵称" }` | `{ peer: {kind,id,title,username} }` |

说明：`send-code` 需要先在 UI 里填 apiId/apiHash（从 https://my.telegram.org 获取）。
账号归属非 DC2 时 Telegram 返回 `PHONE_MIGRATE_n`，服务端会自动切到目标 DC 重试并记住它（`account.dc`）。
第二步返回 `{ stage: "password" }` 时表示账号开了两步验证，需要再提交 `{ password }`。

## 触发消息解析（用于 UI 里的“试算”）

| 方法 | 路径 | 请求体 | 响应 |
| --- | --- | --- | --- |
| POST | `/api/trigger/parse` | `{ text: "tg 9.30 签到 btn:立即签到 #kw:签到成功" }` | 建任务：`{ ok: true, task: Task, explanation, autoName? }`；管理命令：`{ ok: true, command: "list" \| "run" \| …, argument }` 或 `{ ok: false, error }` |
| POST | `/api/command` | `TaskInput` 草稿 | `{ command: string, hint: string \| null }`（编辑器「等价指令」实时预览用） |

## 手动触发一次调度

| 方法 | 路径 | 响应 |
| --- | --- | --- |
| POST | `/api/tick` | `{ ok: true, ran: [LogEntry], nextRunAt: number \| null }` |

## 仅 Worker → DO 内部调用

下面这些端点只给 Worker 内部使用（`proxyToAgent` 会重建请求头，外部无法注入标记），
不属于对外契约，仅供 Worker 内部调用：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/auth/turnstile` | 读取 Turnstile 配置（要求 `x-internal-call: turnstile`） |
| POST | `/api/auth/attempt` | 登录失败限速计数（Worker 代理调用） |
| POST | `/api/notify/event` | 登录锁定等 Worker 侧事件通知（要求 `x-internal-call: notify`） |
