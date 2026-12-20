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
| 💬 **Message as config** | Send `9.30 签到` in Saved Messages to create a task; forward/reply to a bot message to auto-detect the target (task name comes from the bot's display name) |
| 🎲 **Daily random message** | `8.30-9.30 rand:早上好\|午安\|晚上好 @some_group` — send random content at a random moment inside a window |
| 🖥 **Admin dashboard** | Account login wizard, task editor, step logs, log filtering and pagination, trigger syntax tester |
| 📡 **Live execution logs** | Manual runs show per-step live output, duration, and final result |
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

After deployment, open `https://cf-tg-checkin.<your-subdomain>.workers.dev`:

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

**Modifiers**

| Syntax | Meaning |
| --- | --- |
| `#kw:签到成功\|已签到` | Success keywords (any match succeeds) |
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
```

> All syntax below omits the `tg` prefix; include it when sending (or change the prefix to your liking).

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

## Telegram-side IP / ban risk

| Fact | Conclusion |
| --- | --- |
| A DO is **single-instance, fixed-region**, and does not change colo per request | “Hot switching” only happens during eviction/migration, not normally |
| After migration, the egress IP may change colo | Telegram tolerates IP changes well (mobile networks change dozens of times a day) |
| Egress is a datacenter IP | Occasionally requires re-verification; tap once in the official app; this is not a ban |
| Real triggers | Mass sending / spam / multiple accounts sharing apiId / sudden traffic spikes |
| `AUTH_KEY_DUPLICATED` | Triggered only by concurrent use of the same auth key from multiple IPs; single-instance DO + 30-second reuse minimizes concurrency |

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
- Notifications can be pushed to **DingTalk / WeCom / Feishu** group bots (pick the channel in Settings; DingTalk supports a signing secret,
  stored server-side only) or any custom Webhook (generic JSON)
- **Multiple notification types** (11): execution failure / auto-pause after consecutive failures / recovery after failure / session expired / connection error /
  login failure / execution success / daily digest / weekly digest / storage warning / success-rate warning
  - Daily digest: today's pass/fail counts, success rate, failed tasks; weekly digest: this week vs last week + most-failed tasks
  - Digests use **Markdown** on DingTalk and WeCom, and **interactive cards** on Feishu (two-column metrics + details + notes),
    which read better than plain text; Telegram and generic JSON stay plain text
  - Storage warning: alerts when DO storage usage exceeds the threshold (default 70%); current usage is shown on the About page
  - Success-rate warning: alerts when the last 7 days' success rate is below the threshold (default 80%) — catches “occasional failures that never hit 3 consecutive failures”
- For DingTalk/WeCom/Feishu you only need the **bot token**; the URL is generated by the app. Only «自定义渠道» needs a full URL.
  The DingTalk «加签密钥» field appears only when DingTalk is selected
- After configuring notifications, click **«发送测试通知»** to verify: it sends a real message using the current unsaved form values,
  and shows results and error reasons for both Telegram / Webhook channels
- Recommended: add **Cloudflare Access** and set `ALLOWED_HOSTS` to your custom domain (otherwise workers.dev bypasses Access)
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
