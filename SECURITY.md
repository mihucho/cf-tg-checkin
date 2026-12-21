# 安全审计记录

> 适用版本：0.2.2 起。每次新增攻击面（新接口、新输入）都应在这里补一行。
> 审计方式：本地 `wrangler dev` 起真实 workerd + curl/浏览器实攻，不只是读代码。

## 威胁模型

| 角色 | 能力 | 应该能做什么 | 不该能做什么 |
| --- | --- | --- | --- |
| 匿名互联网用户 | 能访问自定义域名与 `*.workers.dev` | 自定义域名上：看登录页、`GET /api/version`、`GET /api/session`、调用 `/api/hook/<channelId>`（仅持有通道 token 时）；`*.workers.dev` 上仅放行精确匹配的 `/api/hook/<channelId>`（其余路径一律 403，仅持有 token 时可用） | 读任务/日志/配置、触发任何管理操作；经 `*.workers.dev` 访问管理界面、静态资源、`/api/version`、`/api/state` 或其他路径 |
| 持有通道 token 的外部系统 | 能调用 `/api/hook/:channelId` | 向该通道绑定的固定目标投递文本（受限额约束） | 指定任意目标、访问管理接口、读通道配置/其他通道 |
| 持有 ADMIN_PASSWORD 的人 | 能登录 | 管理任务、登录 Telegram、执行签到、管理 Webhook 通道 | —（单管理员模型） |
| 控制会话里能发言的人 | 能在收藏夹/群里发消息 | 在 `self`（收藏夹）里就是本人 | 若控制会话是群且未配 `adminUserId`，**不能**指挥这个账号 |
| 目标机器人 | 能给账号发消息 | — | 不能让账号做任何操作（机器人消息被忽略） |
| Cloudflare | 托管方 | — | 不属于本项目的防护范围 |

**核心资产**：Telegram session（等价于账号登录态）、`api_id`/`api_hash`、ADMIN_PASSWORD。
这些只存在 Worker secret 与 DO 内嵌 SQLite 里，从不出现在接口响应或前端。

## 本轮实测结论

| # | 攻击 | 期望 | 实测 | 状态 |
| --- | --- | --- | --- | --- |
| 1 | 未带 Cookie 访问 `/api/state`、`/api/logs`、`/api/tasks/1/run` | 401 | 401 | ✅ |
| 2 | 伪造 Cookie：空签名 / 乱签名 / 错版本前缀 / 空值 | 401 | 401 | ✅ |
| 3 | 用正确密钥签的**过期** token | 401 | 401 | ✅ |
| 4 | 篡改签名末位 / 篡改 exp（不改签名） | 401 | 401 | ✅ |
| 5 | 路径绕过：`/api/../api/state`、`/api//state`、`/api/%73tate`、`/api/state/` | 401 | 401 | ✅ |
| 6 | `/API/state`（大写） | 落到静态资源（SPA fallback），不泄露数据 | 200 = index.html | ✅（只是页面） |
| 7 | 公开端点泄露 | 只有版本信息 | `/api/version` 仅 `version/commit/buildId/worker` | ✅ |
| 8 | `XSS`：任务名/目标名/步骤文本塞 `<img onerror>` `<script>` | 纯文本渲染 | DOM 里 0 个 img/script，无 alert | ✅ |
| 9 | SQL 注入：`?limit=abc` / `?limit=1 OR 1=1` / `?limit[]=1` | 不报错、不泄露 SQL | 参数非法时回落默认值 | ✅（已修） |
| 10 | 登录爆破：错误密码 ×20 | 触发限速 | 第 10 次起 429 + `Retry-After` | ✅（已修） |
| 10b | 配了 Turnstile 时：无 token / 错误 token | 400 拒绝 | `请先完成人机验证` / `人机验证未通过（invalid-input-response）` | ✅ |
| 10c | Turnstile Secret 是否会回传给前端 | 不回传 | `/api/settings` 与 `/api/state` 里 `turnstileSecretKey` 恒为空，只有 `turnstileSecretConfigured: true` | ✅ |
| 11 | 锁定期内用**正确**密码 | 仍然 429 | 429 | ✅（限速不可绕过） |
| 12 | 超大请求体（1 MB） | 413 | 413 | ✅（已修） |
| 13 | 超长触发文本（200 KB） | 拒绝或截断 | 413（body 上限）/ 解析时截到 2000 字符 | ✅（已修） |
| 14 | 跨站写请求（`Origin: https://evil.example` + Cookie） | 403 | 403 | ✅（已修） |
| 15 | 并发 10 次「立即执行」 | 串行排队、不重复并发 | 全部 200，DO 内串行 | ✅ |
| 16 | 群聊控制会话里非本人发言指挥账号 | 忽略并记日志 | 非 `self` 且未配 `adminUserId` 时忽略 | ✅（已修） |
| 17 | 安全响应头 | 有 CSP / nosniff / 防 iframe | 见下 | ✅（已修） |
| 18 | 构建产物 / 仓库是否残留密钥 | 无 | `grep` 无 `dev-password`；`.dev.vars` 未入库 | ✅ |

### 安全响应头（实测）

```
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
  img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: no-referrer
Permissions-Policy: geolocation=(), microphone=(), camera=()
```

`/api/*` 额外固定 `Cache-Control: no-store`（避免状态被缓存）。

## 本轮修复

| 问题 | 修复 | 位置 |
| --- | --- | --- |
| `?limit=abc` 把 `SQLITE_MISMATCH` 原文返回给前端 | `intParam()` 严格解析；`publicError()` 把 DB 类错误统一成「请求参数不合法」 | `backend/agent.ts` |
| 输入长度无上限（1 MB 任务名能落库） | 名称 80 / 句柄 80 / 步骤文本 500 / 关键词 20×60 / 步骤数 20 / 随机选项 10；`threadId`、行列号也做范围校验 | `backend/agent.ts` `normalizeTaskInput` |
| 请求体无上限 | 64 KB（先看 `content-length`，再校验实际长度） | `backend/index.ts` |
| 登录无限制 | 同 IP 10 次失败 / 10 分钟 → 429 + `Retry-After`；计数在 DO SQLite（多 colo 一致）；锁定期间正确密码也拒绝 | `backend/index.ts` + `backend/agent.ts` `/auth/attempt` + `backend/db.ts` |
| 无 CSRF 纵深防御 | 状态变更方法校验 `Origin` 与本站 host 一致；Cookie 本来就是 `SameSite=Lax; HttpOnly; Secure` | `backend/index.ts` |
| 无安全响应头 | 新增 `frontend/public/_headers`（CSP 等）+ API 响应头 | `frontend/public/_headers`、`backend/index.ts` |
| 群聊控制会话可被任意成员指挥 | 非 `self` 且未配 `adminUserId` 时只接受本人发出的消息，并记一条 warn 日志 | `backend/agent.ts` |
| 登录态无法吊销 | TTL 30 天 → 7 天；改 `ADMIN_PASSWORD` / `SESSION_SECRET` 可让全部旧 Cookie 立即失效 | `backend/index.ts` |
| `findTask` 的 LIKE 未转义通配符 | 按名称查找任务时转义 `%` `_` | `backend/db.ts` |

## 残余风险（已知、可接受）

1. **单口令、无二次认证**：口令泄露即等于管理员。已提供两层可选加固：Cloudflare Turnstile 人机验证（防脚本爆破）与 Cloudflare Access 身份代理（防口令泄露）。建议叠加 Cloudflare Access（邮箱/SSO 身份代理）或放在内网/私有域名后：
   配置步骤见 [docs/DEPLOY.md](docs/DEPLOY.md#用-cloudflare-access-兜一层可选强烈建议)，
   `*.workers.dev` 已只放行精确匹配的 `/api/hook/<channelId>`（其余 403），仍建议用 `ALLOWED_HOSTS` 把管理入口限定为自定义域名。
2. **无状态 Cookie 不能单点吊销**：只能靠缩短 TTL 或换密钥全局失效（已把 TTL 降到 7 天）。
3. **`api_id` 与 session 存在 DO 里**：Cloudflare 侧可见；这是托管模型的固有信任。
4. **Telegram 侧风险**：数据中心出口 IP 登录用户账号，极端情况下会要求重新验证（不是封号）；详见 README「关于 Telegram 侧的 IP / 封号风险」。
5. **控制会话是群时依赖 `adminUserId`**：没配就只能本人发言（已限制），但账号本身能往任意目标发消息 —— 这是功能，不是漏洞。
6. **`/api/tasks/run-all` 会让一次请求跑完全部任务**：耗时可能超过浏览器等待，但 DO 侧串行、不会并发爆炸。
7. **限速按 IP**：Cloudflare 视角的客户端 IP，NAT 后的多人会共享额度（单管理员场景无所谓）。

## 入站 Webhook 网关（0.24.0）

新增攻击面：公开的 `POST /api/hook/:channelId` 与管理接口 `/api/hooks*`。

| 检查项 | 设计 / 实现 | 状态 |
| --- | --- | --- |
| 路由放行范围 | 精确匹配 `^/api/hook/[A-Za-z0-9_-]+$`，在登录校验前处理，不走 Cookie、不走 `originRejected`；仅允许 POST；16 KB 体积上限；所有响应 `no-store` | ✅ |
| 专用转发路径 | 独立转发函数以原始字节 body 转发（不解码重编码），仅透传白名单头 `content-type` / `authorization` / `x-hook-token` / `idempotency-key` / `x-hook-signature` / `x-hook-timestamp` / `x-cf-colo` | ✅ |
| 鉴权位置 | token / HMAC 校验在 DO 的 `serialize()` 内完成；Worker 不查 token | ✅ |
| token 存储 | 32 字节随机 token 只显示一次；库里只存 SHA-256 哈希；比较用常量时间比较；支持轮换（旧 token 立即失效）与删除 | ✅ |
| HMAC 模式 | 可选 `X-Hook-Signature: sha256=<hex>` 覆盖 `<timestamp>\n<idempotencyKey>\n` + 原始 body 字节；要求 `X-Hook-Timestamp`（±5 分钟）与 `Idempotency-Key`；密钥只存服务端，接口只返回 `hmacSecretConfigured` | ✅ |
| 目标绑定与写回 | 外部请求不能指定目标；目标只来自通道配置；所有响应 `target` 走 `redactTarget()`；PATCH 字段白名单不写 `token_hash` / `hmac_secret`，目标身份未变时保留服务端 `accessHash` 等隐藏字段 | ✅ |
| 输入与输出 | JSON 字段类型校验、文本上限 4000 字符截断标注；模板只做纯文本占位符替换，不解析 Markdown / HTML；幂等键 ≤128 | ✅ |
| 幂等与滥用防护 | 单通道分钟 / 天限额 + 全局每天 500 + `content_hash` 持久化同内容 60 秒去重 + 幂等键（同键不同内容 409）；无效 token / 签名按来源 IP 每分钟 30 次；超限 429 + `Retry-After` | ✅ |
| 队列与重试 | 先落库再发送；tick 约 20 秒预算覆盖前置检查、连接建立与各阶段（删除/队列/轮询/任务分别绑定 preTaskDeadline / hookDeadline / tickDeadline），未发项保持 pending；调用前预算不足不启动，已启动 RPC 超时按连接错误计入 1/5/15 分钟退避最多 3 次，业务错误不重试；投递日志 `source: "webhook"` 不含 token；发送端口可注入（单测 Fake 覆盖） | ✅ |
| 记录清理 | `sent` / `failed` 队列记录保留 7 天，tick 每次分批清理（单批 ≤200 行）；删除通道时级联删除队列与 kv | ✅ |
| workers.dev 旁路 | 请求主机是 `*.workers.dev` 时只放行与 Worker 路由同一精确正则 `^/api/hook/[A-Za-z0-9_-]+$` 的路径；`/api/hook/`、`/api/hook/a/b`、管理界面、静态资源、`/api/version` 及其他 `/api/*` 一律 403；管理界面登录与版本检查必须走自定义域名 | ✅ |
| Cloudflare Access | 文档与设置页明确：Access 需为 `/api/hook/*` 添加 Bypass 策略；管理界面继续受 Access 保护 | ✅（部署配置项） |
| 自身消息回环 | 入站发送到控制会话时把消息 id 写入 `ownMessages`，避免触发器轮询把它当指令再次解析 | ✅ |

遗留边界：

- **at-least-once**：Telegram 发送成功但状态回填前 DO 被驱逐，重试可能重复投递一次；幂等键只保证外部客户端重试不重发。
- **token 泄露**：通道 token 等价于向绑定目标发消息的能力；建议一通道一用途、设较低限额，泄露后立即轮换或删除。
- **单口令管理**：通道管理接口仍只受管理登录保护，部署时仍建议叠加 Cloudflare Access 与 `ALLOWED_HOSTS`。

## 关键词监控转发（0.28.0）

新增攻击面：登录态接口 `/api/monitors*` 与由用户配置驱动的 `messages.getHistory` / `messages.forwardMessages` / `sendMessage` 出站调用。

| 检查项 | 设计 / 实现 | 状态 |
| --- | --- | --- |
| 鉴权与缓存 | 所有 `/api/monitors*` 走 Worker 登录校验与 `Origin` 校验；DO 响应统一 `no-store`；错误统一 `publicError()`，不泄露驱动错误 | ✅ |
| 输入规范化 | 名称 ≤60；关键词与排除词各 ≤20 条、单条 ≤100 字符；`pollMinutes` 1–60；`dailyCap` 1–500；`quietHours` 0–23 整数；`matchMode` 只允许 `any` / `all` | ✅ |
| 正则安全 | `useRegex` 时复用 `validateSafeRegex`（拒绝反向引用、嵌套量词、重复交替等病态结构，长度 ≤200），明确拒绝 `/pattern/flags` 与 `/pattern/` 包裹写法（不建模 flags）；匹配输入截断 4000 字符，普通关键词做 Unicode NFKC 规范化、正则保留显式语义，接受残余复杂度风险 | ✅ |
| 目标与脱敏 | 来源只允许 `channel` / `chat`，拒绝私聊、收藏夹/当前账号、控制会话与转发目标自身；`forwardTo` 字符串经目标规范化；创建/PATCH 的 HTTP 规范化阶段一律丢弃客户端 `accessHash`，仅在服务端解析或 PATCH 继承既有值时写入；解析出真实 id/username 后再次做同一套身份校验，修改控制会话时与每次轮询前（含首次轮询前解析实体类型）复查现有监控，冲突或来源不是频道/群组时自动停用；接口回传的 `source` / `forwardTo` 全部走 `redactTarget()`，不返回 `accessHash`；PATCH 字段白名单，身份未变时保留服务端规范 id / `accessHash` 而不是信任客户端 | ✅ |
| 防回环 | 自己发的消息（`out` / 发送者 id / 来源会话维度自身消息登记）不命中；识别到的自身消息、转发与投递到监控来源的消息 id 登记进按账号 id 隔离的来源维度 `ownMessages`（登出/切换账号清理，最后引用该来源的监控删除/改走时回收）；转发到控制会话/收藏夹的消息 id 登记进控制会话 `ownMessages`，避免触发器轮询把转发内容当指令；手动转发与自动补发前用命中来源快照 + 当前配置重新校验，冲突拒绝 | ✅ |
| 轮询限额 | 最多 10 个监控；`minId + offsetId` 从旧到新翻页，单轮最多回看 500 条、处理 50 条；积压超过 500 条写 warn 并明确跳过更早积压；停用/重新启用把旧 `pending` 转为未转发终态，不自动补发；不静默丢消息 | ✅ |
| 发送频率与封号风险 | 每日转发上限按真正发送时的本地日与 `forwarded_at` 统计，发送前原子占用名额，自动与手动转发共用入口；单轮上限；1 小时内命中 >100 条自动暂停并通知；静默时段只记录不转发不通知；FloodWait 写 `backoff_until` 并设置按 Telegram 账号命名空间保存的账号级监控冷却，阻止所有监控轮询、试运行与手动 `/run`/手动转发（手动返回 429） | ✅ |
| 重复副作用 | `(monitor_id, generation, source_msg_id)` 唯一索引去重（来源修改递增代次并重建索引）；命中先落库 `pending` → `sending` → `confirmed`，并持久化来源快照，来源修改后重试/手动转发/链接仍用快照；崩溃遗留 `pending` 安全补发；`sending` 标 `uncertain` 不自动重转，需在 UI 手动转发或忽略；禁转来源降级复制文本 + 原消息链接（截断正文时保留链接）；旧库升级回填来源快照，无法确认来源的遗留 pending 转 uncertain | ✅ |
| tick 预算与隔离 | 监控搭 tick 同一次 `withClient`，在触发轮询之后、到期任务之前，使用全局截止时间并给到期任务预留预算，到点即停；单监控错误不拖垮任务执行 | ✅ |
| 存储与清理 | 命中记录保留 30 天，tick 每次分批清理（单批 ≤200 行）；删除监控级联删除 `monitor_hits` 与通知节流 kv；日志 `source: "monitor"` 不记录 token/密钥 | ✅ |
| 通知节流 | 新增 `monitor_hit` 事件，节流键 `notify:monitor_hit:monitor:<id>:at`，不同监控互不压制；自动暂停通知强制绕过节流窗口 | ✅ |

遗留边界：

- **不是实时监听**：延迟约等于 `pollMinutes`（1–60 分钟）；只监控频道/群组，不支持私聊。
- **at-least-once**：转发请求发出后若进程被驱逐，命中留在 `sending` 并标为 `uncertain`，需要人工核对/手动转发或忽略；不会自动重复发送，但人工确认前不确定是否已送达。
- **残余正则风险**：安全子集校验覆盖已知回溯炸弹结构，仍接受残余复杂度风险；输入截断 4000 字符。
- **FloodWait 与限流**：遇 FloodWait 整轮退避并进入账号级监控冷却；其他 Telegram 业务错误标为 `uncertain` 并记录日志，不自动重试。

## 自测脚本（本地）

```bash
npx wrangler dev --port 8800 &        # 另开一个终端

# 未认证
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8800/api/state           # 401

# 伪造 Cookie
curl -s -o /dev/null -w '%{http_code}\n' -H 'cookie: tg_checkin=v1.99999999999999.x' \
  http://127.0.0.1:8800/api/state                                                  # 401

# 登录 + 参数异常
curl -s -c /tmp/ck -X POST http://127.0.0.1:8800/api/login \
  -H 'content-type: application/json' -d '{"password":"dev-password"}'
curl -s -b /tmp/ck 'http://127.0.0.1:8800/api/logs?limit=abc'                       # 200 且不泄露 SQL

# 爆破限速（第 10 次起 429）
for i in $(seq 1 12); do curl -s -o /dev/null -w '%{http_code} ' -X POST \
  http://127.0.0.1:8800/api/login -H 'content-type: application/json' \
  -H 'cf-connecting-ip: 203.0.113.9' -d '{"password":"wrong"}'; done; echo

# 跨站写请求
curl -s -b /tmp/ck -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8800/api/tasks \
  -H 'content-type: application/json' -H 'Origin: https://evil.example' -d '{}'      # 403
```

## 报告漏洞

开 issue 时请不要贴真实的手机号、session、`api_hash`。
涉及密钥泄露的，请先改 `ADMIN_PASSWORD` / `SESSION_SECRET` 并在 Telegram 里终止该设备的登录。
