# cf-tg-checkin · Telegram Check-in Console

**English** | [简体中文](README-CN.md)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mihucho/cf-tg-checkin)

[![Deploy](https://github.com/mihucho/cf-tg-checkin/actions/workflows/deploy.yml/badge.svg)](https://github.com/mihucho/cf-tg-checkin/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20DO-F38020)](https://developers.cloudflare.com/workers/)
[![Version](https://img.shields.io/github/package-json/v/mihucho/cf-tg-checkin?label=version)](CHANGELOG.md)

> **Telegram auto check-in, running on Cloudflare Workers.** No VPS, no always-on server — send
> `9.30 签到` in Saved Messages to create a task. Uses [teleproto](https://github.com/sanyok12345/teleproto)
> (an active GramJS fork) to talk MTProto directly.

---

## What it does

| Capability | Description |
| --- | --- |
| 🕘 **Scheduled check-ins** | Fixed daily time / random time inside a window / every N hours; optional random jitter before execution to avoid on-the-hour detection |
| 🔘 **Multi-step actions** | Send text → wait for bot reply → click button (by text or row/column) → click next menu layer → decide success by keyword |
| 🌿 **Conditional branches** | Inspect the previous reply (contains / not contains / regex) or current buttons, then stop-success / stop-fail / click / send / skip next / retry later |
| 🔁 **Smart retries** | Classify failures (`timeout / no-reply / button-missing / busy / rejected / auth / config`), retry with a backoff list; failures with side effects are not retried by default, capped at 5 retries per local day |
| 💬 **Message as config** | Send `9.30 签到` in Saved Messages to create a task; forward/reply to a bot message to auto-detect the target (task name comes from the bot's display name) |
| 🎲 **Daily random message** | `8.30-9.30 rand:早上好\|午安\|晚上好 @some_group` — send random content at a random moment inside a window |
| 🖥 **Admin dashboard** | Account login wizard, task editor, step logs, log filtering and pagination, trigger syntax tester |
| 📡 **Live execution logs** | Manual runs show per-step live output, duration, and final result |
| 📥 **Inbound Webhooks** | Channels bound to a target + template + rate limits; hashed bearer tokens or HMAC signatures; queued with idempotency, retries and 7-day delivery history |
| 📊 **Reply data extraction** | Extract numbers or text from bot replies with presets or custom regex; per-target trends, threshold/change alerts and metric cards on the overview |
| 🧩 **Task template library** | Built-in catalog (17 generic templates using placeholders), my templates (migrated from old settings, max 50), JSON import with preview, variable substitution, and save any task as a desensitized template |
| 🔎 **Keyword monitoring & forwarding** | Watch channels/groups for keywords or safe regex and forward hits to Saved Messages or a target; old-to-new paged catch-up, exclude words, quiet hours, daily caps, FloodWait backoff and automatic pause above 100 hits/hour |
| 🗄 **Zero extra services** | Session / tasks / logs all live in Durable Object embedded SQLite; no D1 or KV needed |

---

## Quick start

```bash
git clone https://github.com/mihucho/cf-tg-checkin.git
cd cf-tg-checkin
npm install
npx wrangler login
npx wrangler secret put ADMIN_PASSWORD    # dashboard password; openssl rand -base64 24 recommended
npm run deploy
```

After deployment, open your custom domain (bind one to the Worker; requests to `*.workers.dev` only
serve `/api/hook/*` and return 403 everywhere else):

1. Log in with `ADMIN_PASSWORD`
2. On the **Account** page, enter `apiId` / `apiHash` (from [my.telegram.org](https://my.telegram.org)) + phone number → verification code → (two-step password if set)
3. Send a trigger message in Telegram **Saved Messages** (**must start with `tg` by default**, so casual notes are ignored):

```
tg 9.30 签到 btn:"每日签到" #kw:签到成功
```

Within a minute you will receive a `✅ 已创建任务 #1` confirmation (the first task also comes with a syntax cheat sheet).

> The prefix can be changed or disabled: Settings → «触发前缀». Empty = parse every message (best for a dedicated Saved Messages account).

> Prefer not to use the CLI? Click the **Deploy to Cloudflare** button above — it forks the repo, creates the Durable Object automatically,
> and prompts you for `ADMIN_PASSWORD`. See **[docs/DEPLOY.md](docs/DEPLOY.md)** for all four deployment options.

---

## Trigger syntax

```
[time] [actions...] [#modifiers...]
```

Time can appear anywhere (`9 /start ...` and `https://t.me/bot 9 签到` both work).

**Time**

| Syntax | Meaning |
| --- | --- |
| `9` / `9点` / `9点半` / `9.30` / `09:30` / `0930` | Every day at that time |
| `8.30-9.30` | Every day at a random time inside the window (cross-midnight supported) |
| `每30分` / `每2小时` / `every30m` / `2h` | Run at an interval |

**Actions** (executed in order)

| Syntax | Meaning |
| --- | --- |
| `签到` / `"签到 打卡"` | Send text (adjacent bare words are joined; emoji text like `📅 每日签到` works without quotes) |
| `btn:立即签到` | Click a button matching the text (exact → contains after stripping icons/spaces → case-insensitive) |
| `btn:0,1` | Click a button by row/column (0-based) |
| `num:2` | Send a raw number, for bots that only accept numeric choices |
| `wait:5` | Wait an extra 5 seconds (on top of the default step interval) |
| `rand:早安\|午安\|晚上好` | Pick one option at random and send it |
| `say:文本` | Force text mode (use when the content contains `:`) |
| `if:contains="已签到" stop-ok` | Branch step: previous reply contains the text → stop as success (`if:not=`, `if:regex=`, `if:button=`; actions: `stop-fail`, `btn:"…"`, `say:"…"`, `retry`, `skip`) |

**Modifiers**

| Syntax | Meaning |
| --- | --- |
| `#kw:签到成功\|已签到` | Success keywords (any match succeeds) |
| `#extract:积分` | Preset extraction rule (built-in: 积分 / 余额 / 排名 / 连续天数 / 金币) |
| `#extract:"等级":text="/等级[：:]\\s*(\\S+)/"` | Custom extraction rule: name + `number\|text` + `/wrapped/` regex (capture group 1 is the value; the regex is quoted, `\\` and `\"` escape) |
| `#retry:3@5,15,45:timeout,no-reply,busy` | Smart retry: total attempts (incl. first), backoff minutes, optional retry-on list (default `timeout,no-reply,button-missing,busy`; `any` = all); backoff 0 re-runs once within the same tick |
| `#delay:3` | Seconds between actions (default 3; `0` disables) |
| `#jitter:120` | Random delay of 0–120 seconds before execution |
| `#timeout:40` | Seconds to wait for the bot reply (5–90) |
| `#keep` | Keep the previous message (by default, the previous message is deleted before each run) |
| `#delete:30` | Delete our sent message 30 seconds after sending |
| `#thread:12` | Send to a group topic |
| `#group:日常` | Put the task in a group (filter/batch-operate by group in the left rail) |
| `#once` / `#name:xxx` | Run only once / custom task name |
| `#clean` / `#keep` | Clean the previous message before running (default) / keep it |
| `@here` | Target the **current chat** (no target needed when configuring inside a group) |

> Settings → Execution → «执行前删除上一次自己发的消息» is the global switch: when off, no task deletes
> previous messages. A single task can still opt out with `#keep` (`#clean` only has effect while the global switch is on).

**Target resolution order**

```
@target / t.me/xxx in the message
  → forward / share source
  → sender of the replied-to message (simply reply to the bot's message)
  → most recently forwarded bot (forward first, then send config separately; valid for 30 minutes)
  → default target in Settings
```

Groups and channels work the same way: `@group_name`, `到:-1001234567890`, `@here`, or forward a group message to Saved Messages.
Private groups/channels are resolved via `access_hash`; the entity is fetched automatically before execution if needed.

**Admin commands** (sent in the same control chat, also with the prefix)

```
tg 列表            list all tasks
tg 立即 2          run task #2 immediately (does not affect its next scheduled run)
tg 开启 2 / tg 关闭 2
tg 删除 2          task name is also accepted
tg 帮助            show syntax help
```

> The default control chat is Saved Messages (`self`). If you switch it to a group, fill in «管理员 tg id» in Settings;
> otherwise only messages sent by the account itself are accepted (so other group members cannot command your account).
>
> The default trigger prefix is `tg`: only lines starting with `tg` are treated as commands (a bot link line may precede the prefix);
> casual notes are ignored. Forwarded bot messages are still registered as targets. To change/disable it, go to Settings → «触发前缀» (empty = parse everything).
> If a message looks like config but has no prefix, you will receive a reminder (at most once per 10 minutes).

**Ready-to-use examples**

```
tg 9 /start btn:个人信息 btn:签到            # two-level menu check-in
tg 8.30-10.30 rand:早上好|午安|晚上好 @here   # random message at a random time in a group
tg 每2小时 打卡 #delay:0                     # high frequency, no step delay
tg 9.30 签到 #kw:签到成功 #jitter:300        # keyword check + random within 5 minutes
tg 9.30 签到 if:contains="已签到" stop-ok btn:每日签到   # stop if already checked in, otherwise click
tg 9.30 /start if:contains="请先关注" btn:"关注频道" btn:签到 #retry:3@5,15,45:timeout,no-reply,busy
```

> All syntax below omits the `tg` prefix; include it when sending (or change the prefix to your liking).

---

## Inbound Webhooks

Let external systems (CI, monitoring, RSS, NAS scripts) send a message through your logged-in Telegram
account to a fixed target:

```
POST https://<your-domain>/api/hook/<channelId>
Authorization: Bearer <token>
Content-Type: application/json

{ "title": "Build failed", "body": "main CI is red", "url": "https://example.com/build/123" }
```

- Channels are created in **Settings → 入站 Webhook** and bind a target, optional template
  (`{{title}}` / `{{body}}` / `{{url}}`, plain-text replacement only, max 4000 chars), per-minute / per-day
  limits, and an optional HMAC secret. With HMAC enabled, requests must include `X-Hook-Timestamp` (±5 minutes)
  and `Idempotency-Key`; `X-Hook-Signature: sha256=<hex>` covers
  `<timestamp>\n<idempotency-key>\n` + the raw request body bytes. `text/plain` bodies are also accepted.
- Tokens are shown **once** on create / rotate and stored only as SHA-256 hashes. Channel targets are redacted
  (`accessHash` never returned); PATCH uses a field whitelist and keeps the stored `accessHash` when target
  identity is unchanged. The endpoint is matched exactly as `/api/hook/<channelId>`, allowed before login,
  accepts only `POST`, caps bodies at 16 KB, forwards the raw body bytes, and verifies auth inside the DO.
- Requests are queued and sent by the next tick (usually within ~5 s); duplicate `Idempotency-Key` with the
  same content or identical content within 60 s returns `200 { id, duplicated: true }`, while the same key with
  different content returns `409`. Rate limits: channel minute/day, global 500/day, and invalid auth per IP
  30/minute. Connection errors retry after 1 / 5 / 15 minutes (up to 3 retries); business errors fail without
  retry. The tick has a ~20 s budget that reserves time for due tasks/polling; unsent items stay `pending`.
  Sent/failed records are cleaned up after 7 days in batches of at most 200 per tick.
- **Cloudflare Access**: if your domain is behind Access, add a **Bypass** policy for `/api/hook/*` so external
  callers are not stopped at the login page; the dashboard stays protected and the channel token is the API boundary.
- **workers.dev**: requests to `*.workers.dev` only allow `/api/hook/*`; all other paths (dashboard, assets,
  other `/api/*`) return 403. Use a custom domain for the dashboard, and only add the workers.dev hostname to
  `ALLOWED_HOSTS` when you need it for webhook callers.
- Known boundary: delivery is **at-least-once** — if the DO is evicted after Telegram accepted a message but
  before the queue status is written, that message may be sent again on retry. Idempotency keys protect against
  client retries, not this crash window.

---

## Reply data extraction

After a task runs, configure rules under **Task editor → 数据提取** to extract metrics from bot replies and store time series:

- Built-in presets (积分 / 余额 / 排名 / 连续天数 / 金币) or custom rules with a name, kind (`number` / `text`) and regex (capture group 1 is the value).
- Numbers support thousands separators, decimals and negative values; extraction scans all replies of the run from newest to oldest, and a failed extraction only logs a warning without failing the task.
- Multi-target tasks record metrics per target key, never mixing different targets' latest values.
- Numeric rules have a **统计方式** (`aggregate`): `取最新值` (`total`, default, e.g. remaining chances) compares the latest value; `累计求和` (`sum`, e.g. +1 point per check-in) sums values per task/target/rule for daily/weekly digests (累计总数 + 本周/今日新增, compared with last week's sum); metric alerts for `sum` rules also include 累计总数 and 今日新增.
- Threshold alerts can use `thresholdBasis: "day"` (only for `sum` numeric rules) to compare the current local-day cumulative value (by `Settings.timezone`, including the current extraction); `single` (default) compares the current extraction. Change alerts always compare single extraction values, and alert text states which basis triggered.
- Daily/weekly aggregation is computed by SQL over the complete range (no point-count truncation); intermediate auto-retries do not write metrics, so one execution is only recorded once at its final result.
- The overview shows metric cards (current value, change vs yesterday, sparkline); click one for a 30 / 90-day chart. Task details show the latest metrics.
- Paste a sample in the editor to test a rule (`POST /api/extract/test`); saving re-tests rules with a sample and rejects unsafe regex patterns.
- Commands use `#extract:积分` or `#extract:"等级":text="/等级[：:]\\s*(\\S+)/"`; rule names must be unique per task; 统计方式 (`aggregate`), `unit` and alert settings are auxiliary and only live in JSON export/import (copying a command shows a hint).

---

## Task template library

Open the **模板** tab inside the Tasks page (content area) to browse templates:

- **Built-in catalog**: 17 generic templates (daily check-in, two-level menu check-in, random greeting,
  score / balance / level recording, group check-in, conditional branches, smart retry, etc.) — all use
  placeholders such as `@example_bot` / `@example_group` / `123456789`. They are read-only and can be copied
  into my templates.
- **My templates**: stored in the DO `templates` table (max 50). Old `Settings.templates` entries migrate
  automatically on first read (their command is parsed into a template task; invalid commands fall back to
  sending the raw text). `/api/settings` still exposes the legacy `templates` field for compatibility.
- **Apply flow**: pick a template → fill variables → `POST /api/templates/apply` returns a task draft →
  the task editor opens prefilled; confirm the target and time, then save. Variables use
  `value → default → error`; leftover `{{...}}` placeholders are rejected.
- **Save / export from any task**: the task card menu has「存为模板」and「导出为模板」; the final JSON is shown
  before saving. `accessHash`, numeric target IDs (when no username exists, you are prompted to fill the target),
  phone numbers, token/secret-looking text, logs, metrics and runtime fields are stripped; only the
  `@username` hint is kept.
- **Import**: paste JSON or upload a `.json` file (JSON only, ≤64 KB after compact serialization, ≤50 entries) on the Templates tab or the
  Tasks page menu. Preview first, then confirm; invalid entries are skipped with reasons. The package schema
  is `cf-tg-checkin/template@1` and has no script fields; each task is validated with `normalizeTaskInput`
  (branches, extraction rules, retry policy, safe regex) and a DSL round-trip; `minAppVersion` is compared
  against the current build version.
- **Contributing templates**: add a `backend/templates/builtin/<id>.json` file using only placeholders
  (`@example_bot` / `@example_group` / `123456789`, `example` as author) and register it in
  `backend/templates/builtin/index.ts`; `npm test` validates the whole catalog.

---

## Keyword monitoring & forwarding

The Tasks page has a **监控** tab next to **任务** and **模板**:

- **Source** must be a channel or group (private chats, Saved Messages and the control chat are rejected); forward
  destination is Saved Messages or another target. Source and destination must differ, your own messages never match,
  and forwards into the control chat / Saved Messages are registered as own messages to prevent trigger loops.
- **Rules**: include / exclude keywords (up to 20 each), match mode `any` / `all`, optional regex (reuses the safe
  regex validator; `/pattern/flags` is rejected and regex mode is one entry per line), poll interval 1–60 minutes,
  quiet hours (cross-midnight, `Settings.timezone`), daily forward cap and per-monitor notification toggle. Plain
  keywords use Unicode normalization (case-insensitive); regex keeps explicit semantics.
- **Polling**: pages backwards with `minId + offsetId` (50 per page, up to 10 pages = 500 per round), processes at most
  50 messages per round in ascending order and advances the cursor message by message; the rest stays for the next
  round. Backlogs larger than 500 log a warning and explicitly skip older messages. First enable and re-enable after
  disabling both baseline on the current latest message (the UI warns when re-enabling) — history is never replayed.
  Polling shares the tick connection and global time budget with triggers and due tasks.
- **Delivery & state machine**: native forward first; sources that forbid forwarding fall back to copying text plus the
  original message link (the body is clipped so the link always fits). Hits are stored `pending` → `sending` before
  forwarding → `confirmed` on success, with a source snapshot so later source edits don't re-associate pending retries,
  manual forwards or links; a crash-left `pending` hit is safely retried, while a crash-left `sending` hit becomes
  `uncertain` (manual forward / ignore in the UI, no automatic resend, never silently dropped); disabling / re-enabling
  finalizes old `pending` hits as unforwarded instead of replaying them.
- **Limits & risk**: max 10 monitors; the daily forward cap counts the actual send day (`forwarded_at`) before sending
  and is shared by automatic retries and manual forwards; more than 100 hits in an hour auto-pauses the monitor and
  notifies; FloodWait skips the round, writes `backoff_until` and an account-level cooldown that blocks all monitor
  polling, manual runs and manual forwards; quiet hours only record hits without forwarding or notifying; hits are
  kept 30 days and pruned in batches; deleting a monitor cascades its hits.
- **Dry run**: the create / edit dialog can preview matching against the source's latest 50 messages without forwarding
  or storing hits.
- **API**: all `/api/monitors*` endpoints require login and return `no-store`; `source` / `forwardTo` responses go
  through `redactTarget()` (no `accessHash`); PATCH is field-whitelisted and keeps hidden metadata when target identity
  is unchanged. New notify event `monitor_hit` (on by default, can be disabled, throttled per monitor for 1 hour).

---

## Why it runs on Workers

Telegram userbot protocol is MTProto and needs a TCP connection, while Workers are stateless and can be evicted at any time.
The project makes a few trade-offs around that constraint:

| Constraint | Solution |
| --- | --- |
| Workers have no `node:net` | Custom `Transport` using `cloudflare:sockets` to connect directly to Telegram DCs (`backend/telegram/socket.ts`) |
| workerd bans `eval` / `new Function` | teleproto uses them to generate TL field codecs; the build swaps in an interpreted version (`build/patches/fieldCodec.js`) |
| DOs are evicted, long connections cannot be kept | Reconnect per operation (using the auth key from session, 1 RTT), reuse the same connection for up to 30 seconds, disconnect when idle |
| Scheduled tasks | DO alarms for precise scheduling (`nextRunAt` persisted), Cron Trigger as fallback |
| No update pushes | No push dependency: poll bot replies before clicking, poll the control chat for triggers |
| No persistent connection → empty entity cache | Store targets as `@username`/`access_hash`, persist the entity cache in the DO, warm up with `getDialogs()` and retry on failure |

---

## Deployment options

| Option | In one sentence | Best for |
| --- | --- | --- |
| **Deploy button** | Click the top button, log in to Cloudflare, enter the password | Getting started immediately |
| **Workers Builds** | Connect your repo in the dashboard, deploy on `git push` | Long-term maintenance |
| **GitHub Actions** | Built-in workflow: typecheck + test + deploy | Full CI |
| **Local wrangler** | `npm run deploy` | Full control |

Full steps, secrets configuration, and troubleshooting → **[docs/DEPLOY.md](docs/DEPLOY.md)**

### Configuration

| Name | Description |
| --- | --- |
| `ADMIN_PASSWORD` | **Required**, dashboard password |
| `SESSION_SECRET` | Optional, cookie signing secret (falls back to the password) |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | Optional, login Turnstile verification; can also be set on the **Settings** page |
| `TG_API_ID` / `TG_API_HASH` | Optional, Telegram credentials via env vars instead of the UI |
| `ALLOWED_HOSTS` | Optional, only allow these hostnames (use with Cloudflare Access) |
| `DO_LOCATION_HINT` | Optional, DO creation region (determines egress colo; only takes effect at creation time) |

> ⚠️ Set the password with `npx wrangler secret put ADMIN_PASSWORD`.
> **Do not** click “Save and Deploy” in the dashboard variables page — it re-uploads the script and may trigger
> `does not export class 'TgAgent'` (cause and recovery in [docs/DEPLOY.md](docs/DEPLOY.md#报错does-not-export-class-tgagent)).

---

## FAQ

**Will tasks still run if I close the browser or don't open the page?** Yes. Scheduling lives entirely in the cloud: the Durable Object alarm is persisted,
wakes up on time, connects to Telegram, sends messages, and disconnects. Even if the instance is evicted or an alarm is missed, the `*/5` Cron Trigger is a fallback.
The web page is just a control panel; closing it changes nothing. The only things that stop tasks are: task disabled/expired, Telegram login invalid (needs re-login),
or turning off «允许用 Telegram 消息管理任务» in Settings.

**Can I create tasks from Telegram while in the “idle / waiting to connect” state?** Yes. Trigger polling is driven by DO alarms: it connects on demand
(using the auth key from session, 1 RTT), reads messages, then disconnects. “Idle” only means there is no socket right now; changes take effect within one polling cycle
(default 60 seconds, configurable). Prerequisite: **Telegram is logged in and «允许用 Telegram 消息管理任务» is enabled**.

**Do I need a server?** No. Everything runs on Cloudflare, and the free tier is enough for personal use (DO requests + one connection per execution).

**Will Telegram ban my account?** Changing IPs itself is not a ban factor; the real risks are logging in from a datacenter IP and abnormal behavior (mass sending / spam).
A few check-ins per day per person is far below the threshold. See “Telegram-side IP / ban risk” below.

**Can I use multiple accounts?** One deployment = one account. For multiple accounts, deploy multiple instances (change `name`), or shard the DO per account.

**How is this different from tg-signer?** tg-signer needs an always-on machine (VPS/Raspberry Pi) running Python; here there is zero ops and no machine,
at the cost of slightly higher per-run latency and no AI image recognition or other heavy tasks.

**How do I deploy code changes?** Run `npm run deploy`, or push to the connected repository. Check `/api/version` or the page footer to confirm the version.

---

## Known limitations

- **Single account**: one Telegram account per deployment
- **DO eviction**: an eviction mid-run fails that run (visible in logs); the next alarm reconnects normally
- **Button types**: supports callback and reply keyboard (sent as text); `url`/`webview`/`switch_inline` are skipped and logged
- **Trigger latency**: trigger messages can be delayed by at most one polling cycle (default 60 seconds, configurable in Settings, minimum 15 seconds)
- **Flood wait**: Telegram rate limits fail immediately and are logged without long waits (to avoid occupying DO time)
- **DC migration**: if the account is not on DC2, it migrates to the target DC and remembers it; if prompted for a new code, click “获取验证码” again
- **Inbound Webhooks**: at-least-once delivery (a crash between Telegram send and status update can duplicate a message); global cap 500/day; text messages only; `*.workers.dev` serves only `/api/hook/*`
- **Reply data extraction**: regex limited to 200 chars and input truncated to 4000 chars; backreferences / nested quantifiers and similar high-risk structures are rejected (residual regex complexity risk remains); raw metric points are kept for 400 days and pruned in batches; `unit` / `alert` are auxiliary settings and are not encoded in commands — use JSON export/import
- **Branches & smart retries**: up to 5 branch steps per task, no nesting; text conditions are treated as not matched when there is no previous reply; retries re-run the steps and may resend commands, and failures with side effects are not retried unless success keywords or a `branch stop-ok` guard is configured (the legacy `autoRetry` switch keeps its historical behavior); at most 5 retries per local day; retries remain at-least-once
- **Keyword monitoring**: not real-time (latency is one poll interval); channels and groups only, no private chats; up to 500 messages scanned and 50 processed per round, with explicit warnings when older backlog is skipped; forwarding is at-least-once and interrupted sends become `uncertain` for manual handling; regex complexity risk remains; hits are kept for 30 days

## Telegram-side IP / ban risk

| Fact | Conclusion |
| --- | --- |
| A DO is **single-instance, fixed-region**, and does not change colo per request | “Hot switching” only happens during eviction/migration, not normally |
| After migration, the egress IP may change colo | Telegram tolerates IP changes well (mobile networks change dozens of times a day) |
| Egress is a datacenter IP | Occasionally requires re-verification; tap once in the official app; this is not a ban |
| Real triggers | Mass sending / spam / multiple accounts sharing apiId / sudden traffic spikes |
| `AUTH_KEY_DUPLICATED` | Triggered only by concurrent use of the same auth key from multiple IPs; single-instance DO + 30-second reuse minimizes concurrency |

Keyword monitoring polls `messages.getHistory` and forwards matching messages: keep the interval at 5+ minutes,
enable quiet hours and daily caps. More than 100 hits in an hour auto-pauses the monitor and FloodWait triggers
backoff, reducing flood/ban risk. Only monitor sources you actually need to forward and keep limits conservative.

To pin the egress region (**only takes effect when the DO is created**):

```bash
npx wrangler deploy --var DO_LOCATION_HINT:apac   # apac/enam/weur/eeur/me/afr/oc/sam
```

Settings → About shows `出口机房 SIN · DO 区域 apac` so you can confirm it.

---

## Security

Full threat model, penetration test record, and residual risks → **[SECURITY.md](SECURITY.md)**

- Password + HMAC-signed HttpOnly cookie (valid 7 days; locked for 10 minutes after 10 failures)
- Optional **Cloudflare Turnstile** verification (set keys in Settings; the secret stays server-side and is never returned)
- State-changing endpoints validate `Origin`; CSP / nosniff / X-Frame-Options security headers are in place
- Notifications can be pushed to **DingTalk / WeCom / Feishu** group bots, **Bark** (iOS push), **Server酱** (Turbo / Server酱³),
  **PushPlus**, or any custom Webhook (generic JSON); pick the channel in Settings (DingTalk supports a signing secret,
  stored server-side only)
- **Multiple notification types** (14): execution failure / auto-pause after consecutive failures / recovery after failure / session expired / connection error /
  login failure / execution success / daily digest / weekly digest / storage warning / success-rate warning / metric change / metric threshold / monitor hit
  - Daily digest: today's pass/fail counts, success rate, failed tasks; weekly digest: this week vs last week + most-failed tasks
  - Daily digests include today's metric-extraction summary / alerts and monitor hits / forwards; weekly digests compare
    this week's metrics and monitor hits with last week (sections are omitted when there is no data)
  - Each channel has its own layout driven by event tone: DingTalk/WeCom Markdown, Feishu interactive cards
    (two-column fields + details + notes), Bark markdown, Server酱/PushPlus Markdown, Telegram plain text with quoted replies;
    generic JSON keeps its legacy fields and adds `event` / `tone` / `card`
  - Storage warning: alerts when DO storage usage exceeds the threshold (default 70%); current usage is shown on the About page
  - Success-rate warning: alerts when the last 7 days' success rate is below the threshold (default 80%) — catches “occasional failures that never hit 3 consecutive failures”
- For DingTalk/WeCom/Feishu/Bark/Server酱/PushPlus you only need the channel **token / SendKey / device key**; the URL is
  generated by the app (Bark also accepts a full push URL or self-hosted server URL). Only «自定义渠道» needs a full URL.
  The DingTalk «加签密钥» field appears only when DingTalk is selected
- After configuring notifications, click **«发送测试通知»** to verify: it sends a real message using the current unsaved form values,
  and shows results and error reasons for both Telegram / Webhook channels
- Recommended: add **Cloudflare Access** and set `ALLOWED_HOSTS` to your custom domain (otherwise workers.dev bypasses Access)
- Inbound Webhook tokens are stored as SHA-256 hashes and only shown once; each channel is bound to a fixed target,
  rate-limited, and can be rotated or revoked; `*.workers.dev` only allows `/api/hook/*`
- Keyword monitor sources are restricted to channels/groups (control chat, Saved Messages and self-forwarding are
  rejected); API responses redact `accessHash` from `source` / `forwardTo`; user regex goes through the safe-regex
  validator; monitor count, poll interval, daily forward cap and hourly hit limit bound outbound traffic
- The Telegram session is stored only in your own Durable Object

---

## Releasing (docs change = release)

For normal code changes, only bump `package.json` / `package-lock.json` and add entries under `[Unreleased]` in `CHANGELOG.md`.
**Do not touch `releases/unreleased.md` or create tags manually.** To release, write the release notes in `releases/unreleased.md`
(set `version` to the current `package.json` version). After pushing to `main`, `.github/workflows/release.yml` automatically:

1. Parses `version` / `title` / `tag` from the document front matter
2. **Version = current version, tag does not exist** → run typecheck + unit tests + bundle check, then insert `CHANGELOG.md`,
   archive the document to `releases/archive/vX.Y.Z.md`, reset the template, commit, create an annotated tag, create a GitHub Release, and trigger deployment
3. **Version = current version, tag already exists** → only update tag / GitHub Release (code already deployed, notes written late)
4. **Version > current version** → bump `package.json` first, then run the full release flow above
5. **`tag: false`** → CHANGELOG, archive, and deploy still run; skip tag and GitHub Release
6. **Still a template (`version: 0.0.0`)** → skip

```bash
# When releasing
$EDITOR releases/unreleased.md      # set version to current package.json version, write notes
git add releases/unreleased.md
git commit -m "docs(release): v0.18.0" && git push
```

Preview locally what the release script will change (no files written):

```bash
node scripts/release.mjs --dry-run
```

> Only this file triggers the release workflow; other changes go through normal CI.
> When `RELEASE_TOKEN` (a PAT with `repo` scope) is configured, the push cascades into deployment;
> otherwise the workflow explicitly runs `gh workflow run deploy.yml`.

## Development

```bash
cp .dev.vars.example .dev.vars   # fill in ADMIN_PASSWORD
npm run dev                      # entry http://127.0.0.1:8787 (Vite, HMR); Worker on 8788, /api proxied automatically
npm run dev:worker               # only wrangler dev (127.0.0.1:8788)
npm run dev:web                  # only Vite dev server (127.0.0.1:8787, /api proxied to 127.0.0.1:8788)
npm test                         # 259 unit tests (pure functions + executor fake client + frontend copy rules)
npm run test:integration         # end-to-end integration tests: real wrangler dev, Worker → DO → SQLite
npm run check                    # typecheck + test + build + bundle export check
```

- Trigger syntax: `backend/schedule/dsl.ts` (update `tests/dsl.test.ts` when changing syntax)
- Scheduling math: `backend/schedule/time.ts` (pure functions, no Intl timezone dependency)
- Action executor: `backend/telegram/executor.ts` (send / poll / click / verdict)
- “Should it run?” guard: `backend/schedule/guard.ts` (anti-duplicate / multiple-per-day cases in `tests/guard.test.ts`)
- Admin UI: `frontend/` (React 19 + Vite + TypeScript + Tailwind CSS v4 + shadcn/Radix, built to `dist/web`)
- Two test layers: `tests/` are fast pure-function unit tests (no runtime required); `scripts/integration.mjs` starts a real
  `wrangler dev` (random port + temporary persistence dir) and verifies routes/login/Origin checks/DO SQLite/dedup/pagination,
  cleaning up the process group automatically (~45 seconds)
- Version lives only in `package.json`: injected into the build, shown in the page footer and `GET /api/version`.
  Releases are done by updating `releases/unreleased.md` and pushing to main (see [CHANGELOG.md](CHANGELOG.md)); **do not run `npm version` manually**

> Local workerd can really connect to Telegram (`cloudflare:sockets` works locally), so the login flow can be tested end-to-end.

<details>
<summary>Project structure</summary>

```
backend/
├── index.ts              Worker entry: login cookie, /api routes, Cron fallback
├── agent.ts              Durable Object: session, scheduling, triggers, execution, API
├── db.ts                 Embedded SQLite: tasks / logs / kv / login rate limit / delayed deletes
├── types.ts env.ts version.ts settings.ts task.ts events.ts update.ts
├── telegram/             socket / transport / client / executor / targets
├── schedule/             time.ts (scheduling) dsl.ts / command.ts (trigger syntax & round-trip) guard.ts
├── notify/               webhook / digest / rate / events / test (notification channels & digests)
├── util/version.ts       Version comparison (update prompt)
└── shims/                Stubs for node built-ins unavailable in Workers
frontend/
├── index.html            Page entry
├── public/               _headers (CSP), theme.js (theme before first paint)
└── src/
    ├── app/              Shared app layer: store / actions / api / feedback / format / overlay
    ├── pages/            Login page and five main pages
    ├── features/         tasks / logs / account / settings modules
    ├── components/       Shell and shadcn/Radix base components
    └── styles.css        Design tokens and page styles (visual baseline)
vite.config.ts            Frontend build config (outputs to dist/web)
build/patches/            No-eval patch for teleproto
tests/                    Pure logic unit tests (time / dsl / buttons / targets / guard / task / executor …)
docs/API.md               Backend/frontend API contract
docs/UI_COPY.md           UI copy guidelines (terminology / naming rules)
docs/DEPLOY.md            Deployment, secrets, troubleshooting
SECURITY.md               Security audit record
```
</details>

---

## References / acknowledgements

- [amchii/tg-signer](https://github.com/amchii/tg-signer) — action pipeline, `sign_at` + `random_seconds` inspiration
- [ssfun/tg-sign-plus](https://github.com/ssfun/tg-sign-plus) — `fixed/range` scheduling, action-as-code
- [teleproto](https://docs.teleproto.dev) — MTProto client (this project implements a Workers transport layer on top of it)
- [core.telegram.org](https://core.telegram.org/api) — `messages.getBotCallbackAnswer`, `ReplyInlineMarkup`, etc.

## License

[MIT](LICENSE) · Issues / PRs welcome
