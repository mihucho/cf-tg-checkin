# cf-tg-checkin · TG 签到台

[English](README.md) | **简体中文**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mihucho/cf-tg-checkin)

[![Deploy](https://github.com/mihucho/cf-tg-checkin/actions/workflows/deploy.yml/badge.svg)](https://github.com/mihucho/cf-tg-checkin/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20DO-F38020)](https://developers.cloudflare.com/workers/)
[![Version](https://img.shields.io/github/package-json/v/mihucho/cf-tg-checkin?label=version)](CHANGELOG.md)

> **Telegram 自动签到，跑在 Cloudflare Workers 上。** 不用买 VPS、不用常驻进程，
> 在收藏夹里发一句 `9.30 签到` 就建好任务。基于 [teleproto](https://github.com/sanyok12345/teleproto)（GramJS 的活跃 fork）直连 MTProto。

---

## 它能做什么

| 能力 | 说明 |
| --- | --- |
| 🕘 **定时签到** | 每天固定时刻 / 时间窗口内随机 / 每 N 小时；执行前可加随机延迟，避免整点被识别 |
| 🔘 **多步骤动作** | 发文本 → 等机器人回复 → 点按钮（按文本或行列）→ 再点下一层 → 用关键词判定成功 |
| 🌿 **条件分支** | 按上一步回复是否包含/匹配正则、或当前按钮是否存在，决定判成功/判失败/点按钮/发文本/跳过下一步/稍后重试 |
| 🔁 **智能重试** | 失败按 `timeout / no-reply / button-missing / busy / rejected / auth / config` 分类，按退避分钟列表重跑整任务；已产生副作用的失败默认不重试，每日上限 5 次 |
| 💬 **消息即配置** | 收藏夹里发 `9.30 签到` 就建任务；转发/回复机器人消息即自动认目标（任务名取机器人的显示名） |
| 🎲 **每天一条随机消息** | `8.30-9.30 rand:早上好\|午安\|晚上好 @某个群` —— 窗口内随机时刻发一条随机内容 |
| 🖥 **管理界面** | 账号登录向导、任务编辑器、步骤日志、日志筛选分页、触发语法试算 |
| 📡 **实时执行日志** | 手动执行时按步骤显示实时输出、耗时与最终结果 |
| 📥 **入站 Webhook** | 通道绑定目标、模板与限额；令牌只存哈希，支持 HMAC 签名；入队幂等、失败退避重试与 7 天投递记录 |
| 📊 **回复数据提取** | 从机器人回复里按预设/自定义正则提取数值或文本，按目标记录趋势、阈值与变化告警，概览页显示指标卡片 |
| 🧩 **任务模板库** | 内置目录（通用模板全部用占位符）、我的模板（旧设置自动迁移，上限 50）、JSON 导入预览与确认、变量替换，任意任务可脱敏存为模板 |
| 🔎 **关键词监控转发** | 监控频道/群组关键词或正则，命中后转发到收藏夹或指定会话；从旧到新翻页回溯不漏消息，支持排除词、静默时段、每日上限、FloodWait 退避与 1 小时内命中超限自动暂停 |
| 🗄 **零额外依赖** | session / 任务 / 日志都在 Durable Object 内嵌 SQLite，不需要 D1 / KV |

---

## 快速开始

```bash
git clone https://github.com/mihucho/cf-tg-checkin.git
cd cf-tg-checkin
npm install
npx wrangler login
npx wrangler secret put ADMIN_PASSWORD    # 管理界面口令，建议 openssl rand -base64 24
npm run deploy
```

部署完打开绑定的自定义域名（走 `*.workers.dev` 时只放行 `/api/hook/*`，其余路径返回 403）：

1. 用 `ADMIN_PASSWORD` 登录
2. 「账号」页填 `apiId` / `apiHash`（[my.telegram.org](https://my.telegram.org) 获取）+ 手机号 → 验证码 →（两步验证密码）
3. 在 Telegram **收藏夹**里发一条配置（**默认要以 `tg` 开头**，避免随手笔记被误解析）：

```
tg 9.30 签到 btn:"每日签到" #kw:签到成功
```

一分钟内会收到「✅ 已创建任务 #1」的确认（首次还会收到一份语法提示）。

> 前缀可以改或关掉：设置 → 「触发前缀」。留空 = 所有消息都解析（适合专门的收藏夹）。

> 不想用命令行？点最上面的 **Deploy to Cloudflare** 按钮，它会 fork 仓库、自动建 Durable Object、
> 并提示你填 `ADMIN_PASSWORD`。四种部署方式的细节见 **[docs/DEPLOY.md](docs/DEPLOY.md)**。

---

## 触发语法

```
[时间] [动作...] [#修饰符...]
```

时间可以写在任意位置（`9 /start ...`、`https://t.me/bot 9 签到` 都认）。

**时间**

| 写法 | 含义 |
| --- | --- |
| `9` / `9点` / `9点半` / `9.30` / `09:30` / `0930` | 每天该时刻 |
| `8.30-9.30` | 每天在窗口内随机一个时刻（跨零点也支持） |
| `每30分` / `每2小时` / `every30m` / `2h` | 间隔执行 |

**动作**（按顺序执行）

| 写法 | 含义 |
| --- | --- |
| `签到` / `"签到 打卡"` | 发送文本（相邻的裸词会自动拼成一句，`📅 每日签到` 不加引号也行） |
| `btn:立即签到` | 点击文本匹配的按钮（精确 → 去图标/空格后包含 → 不区分大小写） |
| `btn:0,1` | 按行列点按钮（0 基） |
| `num:2` | 直接发数字，给只认数字选择的机器人 |
| `wait:5` | 额外等 5 秒（叠加在默认步骤间隔之上） |
| `rand:早安\|午安\|晚上好` | 随机挑一条发送 |
| `say:文本` | 强制当文本（内容里有 `:` 时用） |
| `if:contains="已签到" stop-ok` | 条件步骤：上一步回复包含文本 → 立刻判成功（条件还有 `if:not=`、`if:regex=`、`if:button=`；动作还有 `stop-fail`、`btn:"…"`、`say:"…"`、`retry`、`skip`） |

**修饰符**

| 写法 | 含义 |
| --- | --- |
| `#kw:签到成功\|已签到` | 成功关键词（命中任一即成功） |
| `#extract:积分` | 预设提取规则（内置预设：积分 / 余额 / 排名 / 连续天数 / 金币） |
| `#extract:"等级":text="/等级[：:]\\s*(\\S+)/"` | 自定义提取规则：名称 + `number\|text` + 用 `/` 包裹的正则（捕获组 1 为值；正则整体加引号，`\\` 与 `\"` 转义） |
| `#retry:3@5,15,45:timeout,no-reply,busy` | 智能重试：次数（含首次）、退避分钟列表、可省略的重试条件（默认 `timeout,no-reply,button-missing,busy`，`any` 表示全部）；退避 0 在同轮调度内立即重跑 |
| `#delay:3` | 动作之间的间隔秒数（默认 3，`0` 关掉） |
| `#jitter:120` | 执行前随机延迟 0–120 秒 |
| `#timeout:40` | 等机器人回复的超时（秒，5–90） |
| `#keep` | 保留上一次发的消息（**默认是每次执行前删掉上次发的**） |
| `#delete:30` | 发送后 30 秒删掉自己发的消息 |
| `#thread:12` | 发到群组话题 |
| `#group:日常` | 把任务放进分组（列表左侧按分组筛选/批量操作） |
| `#once` / `#name:xxx` | 只执行一次 / 自定义任务名 |
| `#clean` / `#keep` | 执行前清理上次消息（默认）/ 保留上次消息 |
| `@here` | 目标是**当前会话**（在群里发配置时不用再指定） |

> 设置 → 执行里的「执行前删除上一次自己发的消息」是全局总开关：关闭后所有任务都不删；
> 单个任务仍可用 `#keep` 关闭（`#clean` 只在总开关打开时生效）。

**目标识别顺序**

```
消息里的 @目标 / t.me/xxx
  → 转发 / 分享来源
  → 被回复那条消息的发送者（直接回复机器人的消息即可）
  → 最近转发的机器人（先转发再单独发配置，30 分钟内有效）
  → 设置里的默认目标
```

群组 / 频道同样支持：`@群名`、`到:-1001234567890`、`@here`、或把群里消息转发到收藏夹。
私有群/频道靠 `access_hash` 解析，必要时会在执行前自动补全。

**管理命令**（发在同一个控制会话里，同样要带前缀）

```
tg 列表            查看所有任务
tg 立即 2          立刻跑 2 号任务（不影响下次定时）
tg 开启 2 / tg 关闭 2
tg 删除 2          也可以写任务名
tg 帮助            查看语法
```

> 控制会话默认是收藏夹（`self`）。换成群组时记得在设置里填「管理员 tg id」，
> 否则只接受账号自己发出的触发消息（防止群里他人指挥你的账号）。
>
> 触发前缀默认就是 `tg`：只有以 `tg` 开头的行才算指令（前缀行前面可以放一行机器人链接），
> 随手笔记不会；转发过来的机器人消息仍会自动登记目标。想改/关掉去 设置 → 触发前缀（留空=解析全部）。
> 忘了带前缀但消息看起来像配置时，会收到一次提醒（10 分钟最多一次）。

**几个现成的例子**

```
tg 9 /start btn:个人信息 btn:签到            # 两级菜单签到
tg 8.30-10.30 rand:早上好|午安|晚上好 @here   # 群里随机时刻发一条随机内容
tg 每2小时 打卡 #delay:0                     # 高频、不要步骤间隔
tg 9.30 签到 #kw:签到成功 #jitter:300        # 成功判定 + 5 分钟内随机
tg 9.30 签到 if:contains="已签到" stop-ok btn:每日签到   # 已签到就停，否则点按钮
tg 9.30 /start if:contains="请先关注" btn:"关注频道" btn:签到 #retry:3@5,15,45:timeout,no-reply,busy
```

> 下面所有语法都省略了前缀 `tg`，实际发送时要带上（或把前缀改成你喜欢的）。

---

## 入站 Webhook

外部系统（CI、监控、RSS、NAS 脚本）可以调用接口，用已登录的 Telegram 账号把消息发到预设目标：

```
POST https://<你的域名>/api/hook/<channelId>
Authorization: Bearer <token>
Content-Type: application/json

{ "title": "构建失败", "body": "main 分支 CI 红了", "url": "https://example.com/build/123" }
```

- 在 **设置 → 入站 Webhook** 新建通道：绑定目标、可选模板（`{{title}}` / `{{body}}` / `{{url}}`，只做纯文本替换，
  渲染后上限 4000 字符）、每分钟 / 每天限额，以及可选 HMAC 签名密钥；也接受 `text/plain` 正文。
  HMAC 模式要求请求带 `X-Hook-Timestamp`（±5 分钟）与 `Idempotency-Key`，`X-Hook-Signature: sha256=<hex>`
  覆盖 `<时间戳>\n<幂等键>\n` + 原始请求体字节。
- 访问令牌只在创建 / 轮换时显示**一次**，库里只存 SHA-256 哈希；通道目标回传时已脱敏（不含 `accessHash`），
  PATCH 走字段白名单，目标身份未变时保留服务端已有 `accessHash` 等隐藏字段。入站路径精确匹配
  `/api/hook/<channelId>`，在登录校验之前放行，仅允许 `POST`、请求体上限 16 KB，原样转发原始字节并在 DO 内鉴权。
- 入队后立即唤醒调度，下一轮 tick 消费（通常约 5 秒内发出）；同一 `Idempotency-Key` 且内容相同或 60 秒内相同内容
  返回 `200 { id, duplicated: true }`，同一幂等键但内容不同返回 `409`。限流：单通道分钟/天 + 全局每天 500 +
  无效鉴权每 IP 每分钟 30 次；连接类失败按 1 / 5 / 15 分钟退避、最多重试 3 次，业务错误不重试。
  每次 tick 约 20 秒预算并为到期任务/轮询预留时间，未发项保持 `pending` 留给下一轮；已发送 / 失败记录
  保留 7 天，tick 分批清理（单批 ≤200 行）。
- **Cloudflare Access**：域名如果挂了 Access，需要为 `/api/hook/*` 添加 **Bypass** 策略，否则外部系统会被
  拦在登录页；管理界面继续受 Access 保护，接口安全边界由通道令牌承担。备选方案：外部系统改用
  `*.workers.dev` 地址，并把该主机名加入 `ALLOWED_HOSTS`。
- **workers.dev**：走 `*.workers.dev` 时只放行 `/api/hook/*`，其余路径（管理界面、静态资源、其他 `/api/*`）
  一律 403；管理界面请使用自定义域名。不要在没配 Access 保护的情况下把 workers.dev 主机名当作管理入口。
- 已知边界：投递语义是 **at-least-once** —— 消息发出后、队列状态回填前 DO 被驱逐，重试可能造成重复投递；
  幂等键只保证外部客户端重试不重发。

---

## 回复数据提取

任务执行完成后，可以在「任务编辑器 → 数据提取」里配置规则，从机器人回复里提取指标并记录时间序列：

- 内置预设：积分 / 余额 / 排名 / 连续天数 / 金币；也可以自定义名称、类型（数字 / 文本）和正则（捕获组 1 为值）。
- 数字支持去千分位、小数与负数；提取在本次所有回复中从后往前找第一处命中，提取失败只记警告日志，不影响任务成败。
- 多目标任务按目标分别记录指标，不把不同目标的最后一条混在一起比较。
- 概览页显示指标卡片（当前值、较昨日变化、迷你趋势线），点开可看 30 / 90 天趋势图；任务详情显示最新指标。
- 编辑器里可粘贴样本试算（`POST /api/extract/test`），保存前也会重新试算填了样本的规则；病态正则会直接拒绝保存。
- 指令里用 `#extract:积分` 或 `#extract:"等级":text="/等级[：:]\\s*(\\S+)/"` 配置可执行字段；
  名称在同一任务内唯一，单位与告警设置不写入指令，请用任务导出获取完整配置（复制指令时会提示）。

---

## 任务模板库

任务页内容区新增「模板」页签：

- **内置目录**：首批 17 个通用模板（通用签到、双层菜单签到、随机问候、积分/余额/等级记录、群签到、阶梯菜单、
  条件分支、智能重试等），全部使用占位符（`@example_bot` / `@example_group` / `123456789`）。内置模板只读，可复制为我的模板。
- **我的模板**：存在 DO 的 `templates` 表（上限 50）。旧 `Settings.templates` 首次读取时自动迁移
  （指令解析成模板任务，无法解析的退化为发送原始文本）；`/api/settings` 继续兼容旧 `templates` 字段。
- **套用流程**：选模板 → 填变量 → `POST /api/templates/apply` 返回任务草稿 → 预填任务编辑器 →
  确认目标与时间后保存。变量按「传入值 → 默认值 → 报错」解析，替换后残留 `{{...}}` 会报错。
- **存为模板 / 导出**：任务卡片菜单有「存为模板」「导出为模板」，保存前展示最终 JSON；会剥离 `accessHash`、
  数字目标 ID（没有 username 时提示手填）、手机号、token/密钥样式文本、日志与指标数据以及运行态字段，只保留 `@username` 目标提示。
- **导入**：在模板页或任务页「更多」菜单粘贴 JSON / 上传 `.json` 文件（仅 JSON、压缩后 ≤64 KB、条目 ≤50），
  先预览再确认落库，非法条目逐条报告原因。模板包格式为 `cf-tg-checkin/template@1`，无脚本字段；
  任务配置通过 `normalizeTaskInput`（条件分支、提取规则、重试策略、安全正则）和 DSL 往返校验，
  `minAppVersion` 与当前构建版本比较。
- **贡献模板**：在 `backend/templates/builtin/` 新增 `<id>.json`（只用占位符，作者写 `example`），
  并登记到 `backend/templates/builtin/index.ts`；`npm test` 会校验整个内置目录。

---

## 关键词监控转发

任务页内容区新增「监控」页签（与「任务」「模板」并列）：

- **来源**只允许频道或群组（不支持私聊、收藏夹、控制会话），转发去向可选收藏夹或指定会话；来源与转发去向不能是同一个会话，
  自己发的消息不命中，转发到控制会话/收藏夹时会自动登记为自身消息避免回环。
- **规则**：关键词 / 排除词（各最多 20 条）、任一 / 全部匹配、可选正则（复用安全正则校验，拒绝嵌套量词等病态结构，
  不支持 `/pattern/flags` 写法，正则模式每行一条）、轮询间隔 1–60 分钟、静默时段（支持跨午夜，按设置时区）、每日转发上限与是否通知；
  普通关键词匹配做 Unicode 规范化（大小写不敏感），正则保留显式语义。
- **轮询**：每轮用 `minId + offsetId` 从旧到新翻页回溯（每页 50、最多回看 10 页 = 500 条），按 id 升序最多处理 50 条并逐条推进游标，
  剩余留给下一轮；积压超过 500 条会写警告并明确跳过更早积压。首次启用与停用后重新启用都以当前最新消息为基线，不回放历史
  （重新启用时界面会提示）。轮询搭 tick 的同一次连接与全局时间预算，不挤占到期任务。
- **转发与状态**：优先原生转发；来源禁止转发时降级为复制文本 + 原消息链接（正文截断时保留链接）。命中先落库 `pending` → 转发前 `sending` →
  成功 `confirmed`，并保存命中时的来源快照（来源改了也不影响旧命中的重试、手动转发与链接）；崩溃遗留 `pending` 会安全补发，
  `sending` 标记 `uncertain` 待核对（界面可手动转发或忽略），不会静默丢弃或自动重转；停用/重新启用会把旧 `pending` 转为未转发终态，不自动补发。
- **限额与风险**：最多 10 个监控；每日转发上限按真正发送时的本地日统计，自动与手动转发共用名额；1 小时内命中超过 100 条自动暂停并通知；
  FloodWait 整轮跳过并写退避与账号级冷却（期间所有监控轮询、手动检查与手动转发都暂停）；
  静默时段只记录命中不转发不通知；命中记录保留 30 天并分批清理，删除监控会级联删除命中记录。
- **试运行**：新建/编辑弹窗可对来源最近 50 条消息试匹配并预览，不会转发也不写命中记录。
- **接口**：`/api/monitors*` 全部走登录鉴权与 `no-store`；`source` / `forwardTo` 回传时剥离 `accessHash`，
  PATCH 只接受字段白名单且目标身份未变时保留服务端隐藏元数据。新增通知事件 `monitor_hit`（默认开启，可关，同一监控 1 小时最多一条）。

---

## 为什么能跑在 Workers 上

Telegram 的 userbot 协议是 MTProto，需要 TCP 连接；而 Workers 是无状态、会被随时驱逐的。
这个项目围绕这个矛盾做了几个取舍：

| 难点 | 做法 |
| --- | --- |
| Workers 没有 `node:net` | 自己实现 `Transport`，用 `cloudflare:sockets` 直连 Telegram DC（`backend/telegram/socket.ts`） |
| workerd 禁止 `eval` / `new Function` | teleproto 用它生成 TL 字段读写器，打包时替换成解释执行版（`build/patches/fieldCodec.js`） |
| DO 会被驱逐，长连接保不住 | 每次操作重新连接（用 session 里的 auth key，1 RTT），30 秒内复用同一连接，空闲即断开 |
| 定时任务 | DO alarm 精确调度（`nextRunAt` 落库），Cron Trigger 只作兜底 |
| 收不到 updates 推送 | 不依赖推送：点按钮前轮询机器人回复，触发器轮询控制会话 |
| 无常驻连接 → 实体缓存是空的 | 目标存 `@username`/`access_hash`，实体缓存落地到 DO，失败时 `getDialogs()` 预热重试 |

---

## 部署方式

| 方式 | 一句话 | 适合 |
| --- | --- | --- |
| **一键部署按钮** | 点顶部按钮，登录 Cloudflare、填口令 | 想马上用起来 |
| **Workers Builds** | 控制台连自己的仓库，`git push` 自动部署 | 长期维护 |
| **GitHub Actions** | 仓库自带 workflow：typecheck + test + deploy | 要完整 CI |
| **本地 wrangler** | `npm run deploy` | 完全掌控 |

完整步骤、secrets 配置、排查表 → **[docs/DEPLOY.md](docs/DEPLOY.md)**

### 配置项

| 名称 | 说明 |
| --- | --- |
| `ADMIN_PASSWORD` | **必填**，管理界面口令 |
| `SESSION_SECRET` | 可选，Cookie 签名密钥（不填则复用口令） |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | 可选，登录人机验证；也可直接在**设置页**填 |
| `TG_API_ID` / `TG_API_HASH` | 可选，把 Telegram 凭据放环境变量，省得在界面填 |
| `ALLOWED_HOSTS` | 可选，只允许这些域名访问（配合 Cloudflare Access 用） |
| `DO_LOCATION_HINT` | 可选，DO 创建区域（决定出口机房，仅创建时生效） |

> ⚠️ 口令请用 `npx wrangler secret put ADMIN_PASSWORD` 设置。
> **不要**在控制台变量页点「保存并部署」—— 那会重传脚本，可能撞上 `does not export class 'TgAgent'`
> （原因与恢复见 [docs/DEPLOY.md](docs/DEPLOY.md#报错does-not-export-class-tgagent)）。

---

## 常见问题

**关掉浏览器 / 不开页面还会发吗？** 会。调度完全在云端：Durable Object 的 alarm 存在存储里，
到点自己醒来连 Telegram、发消息、断开；即使实例被驱逐、告警丢失，还有 `*/5` 的 Cron Trigger 兜底。
网页只是控制面板，关掉没有任何影响 —— 唯一会停的情况是任务被禁用/到期、Telegram 登录失效（需要重新登录）、
或你在设置里关掉了「允许用 Telegram 消息管理任务」。

**"空闲/待连接"状态下还能从 Telegram 建任务吗？** 能。触发器轮询由 DO alarm 驱动，到点会现场连接
（session 里的 auth key，1 RTT）、读完消息再断开；"空闲"只表示此刻没有 socket，最迟一个轮询周期
（默认 60 秒，可调）就会生效。前提是**登录了 Telegram 且开了「允许用 Telegram 消息管理任务」**。

**需要服务器吗？** 不需要。整套东西跑在 Cloudflare 上，免费额度对个人足够（DO 请求 + 每次执行一次连接）。

**会被 Telegram 封号吗？** 换 IP 本身不是封号因素；风险在"机房 IP 登录用户账号"和异常行为（群发/刷量）。
单人一天签几次到远低于阈值。详见下面「关于 IP / 封号风险」。

**能多账号吗？** 一个部署对应一个账号。多账号就部署多份（改 `name`），或把 DO 改成按账号分片。

**和 tg-signer 有什么区别？** tg-signer 需要一台常驻机器（VPS/树莓派）跑 Python；这里零运维、不用机器，
代价是单次执行延迟高一些、不支持 AI 识图这类重活。

**改代码后怎么上线？** `npm run deploy`，或 push 到已连接的仓库。用 `/api/version` 或页面底部确认版本。

---

## 已知限制

- **单账号**：一个部署一个 Telegram 账号
- **DO 驱逐**：执行途中被驱逐会失败（日志可见），下一次 alarm 会正常重连
- **按钮类型**：支持 callback 与 reply keyboard（按文本发送）；`url`/`webview`/`switch_inline` 会跳过并记日志
- **触发延迟**：触发消息最多延迟一个轮询周期（默认 60 秒，可在设置里调，最低 15 秒）
- **flood wait**：Telegram 限流时直接失败并记日志，不做长时间等待（避免占满 DO 时间）
- **DC 迁移**：账号不在 DC2 时自动切到目标 DC 并记住；若提示重新取码，再点一次「获取验证码」即可
- **入站 Webhook**：at-least-once 投递（发送后状态未回填就被驱逐可能重复一次）；全局每天上限 500 条；只发文本；`*.workers.dev` 只放行 `/api/hook/*`
- **回复数据提取**：正则限 200 字符、输入截断 4000 字符，拒绝反向引用/嵌套量词等高风险结构（存在残余正则复杂度风险）；指标原始点保留 400 天并按批清理；`unit` / `alert` 属于附属配置，不写入指令，请用 JSON 导出/导入
- **条件分支与智能重试**：单任务最多 5 个条件步骤、不能嵌套；文本类条件在没有上一步回复时按不命中处理；重试会重新发送步骤命令，已产生发送/点击副作用的失败默认不重试（除非配置了成功关键词或 `branch stop-ok` 作为幂等兜底；旧版 `autoRetry` 开关保持历史行为），每日最多发起 5 次重试；重试与前一次执行之间仍是 at-least-once，机器人可能收到重复命令
- **关键词监控转发**：不是实时监听，延迟约等于轮询间隔；只支持频道/群组，不支持私聊；单轮最多回看 500 条、处理 50 条，超出写告警并跳过更早积压；转发为 at-least-once，发送中断的命中标为待核对需手动处理；正则存在残余复杂度风险；命中记录保留 30 天

## 关于 Telegram 侧的 IP / 封号风险

| 事实 | 结论 |
| --- | --- |
| DO 是**单实例、固定区域**的，不会每次请求换机房 | 「热切换」只发生在驱逐/迁移时，不是常态 |
| 迁移后出口 IP 可能换机房 | Telegram 对换 IP 很宽容（手机网络一天换几十次） |
| 出口是数据中心 IP | 偶尔会要求重新验证，官方 App 点一下即可；这不是封号 |
| 真正的诱因 | 群发/刷量/多账号共用 apiId/突增请求 |
| `AUTH_KEY_DUPLICATED` | 同 auth key 多 IP 并发才触发；DO 单实例 + 30 秒复用已把并发降到最低 |

关键词监控会周期性调用 `messages.getHistory` 并按命中频次转发：建议间隔保持在 5 分钟以上、开启静默时段与每日上限；
1 小时内命中超过 100 条会自动暂停，FloodWait 会自动退避，避免账号被限流或标记。转发类功能本身会向 Telegram 发消息，
请只监控确实需要转发的来源并保守设置限额。

想固定出口区域（**只在 DO 创建时生效**）：

```bash
npx wrangler deploy --var DO_LOCATION_HINT:apac   # apac/enam/weur/eeur/me/afr/oc/sam
```

「设置 → 关于」会显示 `出口机房 SIN · DO 区域 apac`，方便确认。

---

## 安全

完整威胁模型、渗透实测记录与残余风险 → **[SECURITY.md](SECURITY.md)**

- 口令 + HMAC 签名的 HttpOnly Cookie（7 天有效，10 次失败/10 分钟锁定）
- 可选 **Cloudflare Turnstile** 人机验证（设置页填 Key 即可，Secret 只存服务端、不回传）
- 状态变更接口校验 `Origin`，CSP / nosniff / X-Frame-Options 等安全头齐全
- 通知可推到 **钉钉 / 企业微信 / 飞书** 群机器人（设置里手动选渠道；钉钉支持「加签」密钥，
  密钥只存服务端）或任意自建 Webhook（通用 JSON）
- 通知类型**多选**（14 种）：执行失败 / 连续失败自动暂停 / 失败后恢复 / 会话过期 / 连接异常 /
  登录失败 / 执行成功 / 日报 / 周报 / 存储告警 / 成功率告警 / 指标变化 / 指标阈值告警 / 监控命中
  - 日报：当天成败、成功率、失败任务；周报：本周 vs 上周对比 + 失败最多的任务
  - 日报/周报在钉钉与企业微信走 **Markdown**、在飞书走**交互卡片**（两列指标 + 明细 + 备注），
    比纯文本好读；Telegram 与通用 JSON 仍是纯文本
  - 存储告警：DO 存储用量超过阈值（默认 70%）时提醒，关于页能看到当前占用
  - 成功率告警：最近 7 天成功率低于阈值（默认 80%）时提醒，专治「偶尔失败、连续失败计数到不了 3」
  - 指标告警：按规则开启值变化 / 阈值告警，同一规则最短间隔 1 小时，不同规则互不压制
- 选好渠道（钉钉/企微/飞书）只需填**机器人 Token**，地址由程序固定生成；只有「自定义渠道」
  才填完整 URL。钉钉的「加签密钥」只在选钉钉时出现
- 配好通知后点「**发送测试通知**」即可验证：会用表单里当前填的值真发一条（不用先保存），
  并分别显示 Telegram / Webhook 两个通道的结果与失败原因
- 建议再叠一层 **Cloudflare Access** 并把 `ALLOWED_HOSTS` 设成你的自定义域名（否则 workers.dev 会绕过 Access）
- 入站 Webhook 令牌只存 SHA-256 哈希且只显示一次；通道绑定固定目标、带限额、可轮换与删除；`*.workers.dev` 只放行 `/api/hook/*`
- 关键词监控来源只允许频道/群组，拒绝控制会话/收藏夹/转发目标自身；接口回传的 `source` / `forwardTo` 剥离 `accessHash`；
  正则保存前走安全校验；监控数量、间隔、每日转发上限与 1 小时命中上限共同限流
- Telegram session 只存在你自己的 Durable Object 里

---

## 发版（改文档即发布）

平时改代码只 bump `package.json` / `package-lock.json` 并写 `CHANGELOG.md` 的 `[Unreleased]`，
**不要动 `releases/unreleased.md`、不要打 tag**。要发布时，把发布说明写进 `releases/unreleased.md`
（`version` 填当前 `package.json` 版本），push 到 `main` 后 `.github/workflows/release.yml` 会自动：

1. 解析文档头部的 `version` / `title` / `tag`
2. **版本号 = 当前版本、tag 还不存在** → 跑 typecheck + 单测 + 打包自检，通过后插入 `CHANGELOG.md`、
   把文档归档到 `releases/archive/vX.Y.Z.md` 并重置模板，提交、打 annotated tag、建 GitHub Release、触发部署
3. **版本号 = 当前版本、tag 已存在** → 只补 tag / GitHub Release（代码已发布、说明写晚了的情况）
4. **版本号 > 当前版本** → 先补 bump `package.json`，再走上面的完整发布
5. **`tag: false`** → CHANGELOG、归档与部署照常，跳过 tag 与 GitHub Release
6. **还是模板（`version: 0.0.0`）** → 直接跳过

```bash
# 要发布时
$EDITOR releases/unreleased.md      # version 填当前 package.json 版本，写说明
git add releases/unreleased.md
git commit -m "docs(release): v0.18.0" && git push
```

本地预览会做哪些改动（不落盘）：

```bash
node scripts/release.mjs --dry-run
```

> 只有这个文件会触发发布工作流，其它改动走普通 CI。
> 配置 `RELEASE_TOKEN`（带 `repo` 权限的 PAT）时由 push 级联触发部署；
> 未配置时由 workflow 显式执行 `gh workflow run deploy.yml`。

## 开发

```bash
cp .dev.vars.example .dev.vars   # 填 ADMIN_PASSWORD
npm run dev                      # 入口 http://127.0.0.1:8787（Vite，前端热更新）；Worker 在 8788，/api 自动代理
npm run dev:worker               # 只起 wrangler dev（127.0.0.1:8788）
npm run dev:web                  # 只起 Vite 开发服务器（127.0.0.1:8787，/api 代理到 127.0.0.1:8788）
npm test                         # 259 个单测（纯函数 + 执行器假 client + 前端文案规则）
npm run test:integration         # 端到端集成测试：真起 wrangler dev，打 Worker → DO → SQLite
npm run check                    # typecheck + test + build + 产物导出自检
```

- 触发语法 `backend/schedule/dsl.ts`（改语法请顺手补 `tests/dsl.test.ts`）
- 调度算法 `backend/schedule/time.ts`（纯函数，不依赖 Intl 时区库）
- 动作执行器 `backend/telegram/executor.ts`（发消息 / 轮询 / 点按钮 / 判定）
- 「该不该跑」的判定 `backend/schedule/guard.ts`（防连发 / 一天多次的用例在 `tests/guard.test.ts`）
- 管理界面 `frontend/`（React 19 + Vite + TypeScript + Tailwind CSS v4 + shadcn/Radix，Vite 构建到 `dist/web`）
- 测试分两层：`tests/` 是纯函数单测（快、无需运行时）；`scripts/integration.mjs` 起真实
  `wrangler dev`（独立端口 + 临时持久化目录）验证路由/登录/Origin 校验/DO 内 SQLite/去重/分页，
  跑完自动清理进程组，约 45 秒
- 版本号只在 `package.json`：构建时注入产物，页面底部与 `GET /api/version` 都用它；
  发版改 `releases/unreleased.md` 并 push 到 main（详见 [CHANGELOG.md](CHANGELOG.md)），**不要手跑 `npm version`**

> 本地 workerd 能真的连 Telegram（`cloudflare:sockets` 本地可用），登录流程可在本地跑通。

<details>
<summary>目录结构</summary>

```
backend/
├── index.ts              Worker 入口：登录 Cookie、/api 路由、Cron 兜底
├── agent.ts              Durable Object：session、调度、触发器、执行、API
├── db.ts                 内嵌 SQLite：tasks / logs / kv / 登录限速 / 延迟删除
├── types.ts env.ts version.ts settings.ts task.ts events.ts update.ts
├── telegram/             socket / transport / client / executor / targets
├── schedule/             time.ts（调度计算）dsl.ts / command.ts（触发语法与指令往返）guard.ts
├── notify/               webhook / digest / rate / events / test（通知渠道与日报）
├── util/version.ts       版本号比较（新版本提示）
└── shims/                Workers 里不存在的 node 内建模块桩
frontend/
├── index.html            页面入口
├── public/               _headers（CSP）、theme.js（首屏前应用外观）
└── src/
    ├── app/              共享应用层：store / actions / api / feedback / format / overlay
    ├── pages/            登录页与五个主导航页面
    ├── features/         tasks / logs / account / settings 业务模块
    ├── components/       壳层与 shadcn/Radix 基础组件
    └── styles.css        设计令牌与页面样式（视觉基线）
vite.config.ts            前端构建配置（产物 dist/web）
build/patches/            teleproto 的 no-eval 补丁
tests/                    纯逻辑单测（time / dsl / buttons / targets / guard / task / executor …）
docs/API.md               前后端接口契约
docs/UI_COPY.md           界面文案规范（术语表 / 命名规则）
docs/DEPLOY.md            部署、secrets、排查表
SECURITY.md               安全审计记录
```
</details>

---

## 参考 / 致谢

- [amchii/tg-signer](https://github.com/amchii/tg-signer) —— 动作流水线、`sign_at` + `random_seconds` 的思路
- [ssfun/tg-sign-plus](https://github.com/ssfun/tg-sign-plus) —— `fixed/range` 调度、动作代码化
- [teleproto](https://docs.teleproto.dev) —— MTProto 客户端（本项目在其之上实现了 Workers 传输层）
- [core.telegram.org](https://core.telegram.org/api) —— `messages.getBotCallbackAnswer`、`ReplyInlineMarkup` 等

## License

[MIT](LICENSE) · Issue / PR 都欢迎
