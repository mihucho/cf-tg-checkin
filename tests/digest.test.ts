/** 日报时间 + 内容 + 通知类型目录 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import {
  buildDigest,
  countTasks,
  digestFailureMessage,
  failedTaskNames,
  nextDigestAt,
  nextDigestRetryAt,
  shouldLogDigestFailure,
  shouldSendDigest,
} from "../backend/notify/digest.ts";
import { localDayStart } from "../backend/schedule/time.ts";
import {
  NOTIFY_EVENTS,
  defaultNotifyEvents,
  isNotifyEventId,
  isThrottledEvent,
  normalizeNotifyEvents,
} from "../backend/notify/events.ts";
import type { LogEntry, Task } from "../backend/types.ts";

const TZ = 8;
/** 2026-10-24 20:00（UTC+8） */
const NOW = Date.UTC(2026, 9, 24, 12, 0, 0);

test("通知类型目录：默认开启的是关键项，且都认识", () => {
  const defaults = defaultNotifyEvents();
  assert.ok(defaults.includes("run_failed"));
  assert.ok(defaults.includes("auto_paused"));
  assert.ok(defaults.includes("daily_digest"));
  assert.equal(defaults.includes("run_success"), false, "执行成功默认关（太吵）");
  for (const id of defaults) assert.equal(isNotifyEventId(id), true);
  assert.equal(isNotifyEventId("hack"), false);
});

test("normalizeNotifyEvents：过滤未知、去重、按目录顺序", () => {
  const normalized = normalizeNotifyEvents(["daily_digest", "hack", "run_failed", "daily_digest"]);
  assert.deepEqual(normalized, ["run_failed", "daily_digest"]);
  assert.deepEqual(normalizeNotifyEvents("not-an-array"), []);
});

test("节流标记：周期性/噪音类事件才节流", () => {
  assert.equal(isThrottledEvent("run_failed"), true);
  assert.equal(isThrottledEvent("daily_digest"), false, "日报一天一次，不需要额外节流");
  assert.equal(isThrottledEvent("weekly_digest"), false, "周报一周一次，不需要额外节流");
  assert.equal(isThrottledEvent("run_success"), false);
  assert.deepEqual(
    NOTIFY_EVENTS.filter((item) => item.throttled).map((item) => item.id),
    [
      "run_failed",
      "session_expired",
      "connection_error",
      "login_failed",
      "storage_warning",
      "success_rate_low",
      "metric_changed",
      "metric_threshold",
      "monitor_hit",
    ],
  );
});

test("nextDigestAt：今天没过就是今天，过了就是明天", () => {
  // 20:00 时，22:00 的日报应该在今天
  const today = nextDigestAt(22, 0, NOW, TZ);
  assert.equal(new Date(today + TZ * 3600_000).toISOString().slice(0, 10), "2026-10-24");
  // 23:00 时，22:00 的日报应该在明天
  const late = nextDigestAt(22, 0, Date.UTC(2026, 9, 24, 15, 0), TZ);
  assert.equal(new Date(late + TZ * 3600_000).toISOString().slice(0, 10), "2026-10-25");
});

test("shouldSendDigest：到点且当天没发过才发", () => {
  const at22 = Date.UTC(2026, 9, 24, 14, 0); // 22:00 本地
  assert.equal(shouldSendDigest({ now: at22, hour: 22, minute: 0, timezone: TZ, lastSentAt: null }), true);
  // 还没到点
  assert.equal(shouldSendDigest({ now: NOW, hour: 22, minute: 0, timezone: TZ, lastSentAt: null }), false);
  // 今天已经发过
  assert.equal(
    shouldSendDigest({ now: at22 + 60_000, hour: 22, minute: 0, timezone: TZ, lastSentAt: at22 }),
    false,
  );
  // 昨天发过，今天还能发
  assert.equal(
    shouldSendDigest({ now: at22, hour: 22, minute: 0, timezone: TZ, lastSentAt: at22 - 86_400_000 }),
    true,
  );
});

test("buildDigest：有数据的日报包含统计与失败任务", () => {
  const content = buildDigest(
    {
      ok: 9,
      fail: 3,
      failedTasks: ["每日签到", "群签到"],
      totalTasks: 5,
      enabledTasks: 4,
      nextRunAt: Date.UTC(2026, 9, 25, 1, 30),
      lastMessage: "命中关键词「签到成功」",
    },
    { timezone: TZ, now: NOW },
  );
  assert.equal(content.title, "📊 签到日报 10/24");
  assert.match(content.text, /执行 12 次：成功 9 · 失败 3（成功率 75%）/);
  assert.match(content.text, /失败任务：每日签到、群签到/);
  assert.match(content.text, /任务 5 个（启用 4）/);
  assert.match(content.text, /下次执行：10\/25 09:30/);
  assert.match(content.text, /最近一次：命中关键词/);
});

test("buildDigest：没执行记录时给一句人话", () => {
  const content = buildDigest(
    { ok: 0, fail: 0, failedTasks: [], totalTasks: 0, enabledTasks: 0, nextRunAt: null },
    { timezone: TZ, now: NOW },
  );
  assert.match(content.text, /今天没有任务执行记录/);
});

test("failedTaskNames：去重且只算失败的", () => {
  const logs = [
    { taskName: "A", ok: false, source: "auto" },
    { taskName: "A", ok: false, source: "auto" },
    { taskName: "B", ok: true, source: "auto" },
    { taskName: "C", ok: false, source: "manual" },
    { taskName: null, ok: false, source: "auto" },
    // 系统日志（例如「目标已自动补全」）不该出现在失败任务里
    { taskName: "系统消息", ok: false, source: "system" },
  ] as unknown as LogEntry[];
  assert.deepEqual(failedTaskNames(logs), ["A", "C"]);
});

test("countTasks：统计启用数", () => {
  const tasks = [{ enabled: true }, { enabled: false }, { enabled: true }] as unknown as Task[];
  assert.deepEqual(countTasks(tasks), { total: 3, enabled: 2 });
});

test("nextDigestAt：目标时间前 60 秒内重算不会跳到次日", () => {
  const before = Date.UTC(2026, 9, 24, 13, 59, 30); // 本地 21:59:30
  assert.equal(nextDigestAt(22, 0, before, TZ), Date.UTC(2026, 9, 24, 14, 0, 0));
  const justBefore = Date.UTC(2026, 9, 24, 13, 59, 0);
  assert.equal(nextDigestAt(22, 0, justBefore, TZ), Date.UTC(2026, 9, 24, 14, 0, 0));
  const past = Date.UTC(2026, 9, 24, 14, 0, 1);
  assert.equal(nextDigestAt(22, 0, past, TZ), Date.UTC(2026, 9, 25, 14, 0, 0));
});

test("nextDigestRetryAt：无通道 / 已改到未来时间 / 达到上限 / 已成功时不再安排重试", () => {
  const failAt = Date.UTC(2026, 9, 24, 14, 0, 0); // 本地 22:00
  const afterFail = failAt + 15 * 60_000;
  const base = {
    kind: "digest" as const,
    timezone: TZ,
    digestHour: 22,
    digestWeekday: 0,
    weeklyHour: 22,
    lastSentAt: null as number | null,
    lastAttemptAt: failAt,
    failDay: String(localDayStart(afterFail, TZ)),
    failCount: 1,
    maxAttemptsPerDay: 6,
    retryMs: 10 * 60_000,
    hasChannel: true,
  };
  // 退避还没到 → 安排到 lastAttempt + retryMs
  assert.equal(nextDigestRetryAt({ ...base, now: failAt + 5 * 60_000 }), failAt + 10 * 60_000);
  // 已过退避时间 → 很快唤醒（而不是 lost）
  assert.equal(nextDigestRetryAt({ ...base, now: afterFail }), afterFail + 1_000);
  // 没有可用通道（退出登录 / 关闭私聊提醒 / 清空 Webhook）→ null，避免 5 秒 alarm 空转
  assert.equal(nextDigestRetryAt({ ...base, hasChannel: false }), null);
  // 把 digestHour 改晚，还没到新的发送时间点 → null
  assert.equal(nextDigestRetryAt({ ...base, digestHour: 23 }), null);
  // 当天次数达到上限 / 已经成功
  assert.equal(nextDigestRetryAt({ ...base, failCount: 6 }), null);
  assert.equal(nextDigestRetryAt({ ...base, lastSentAt: failAt }), null);
  // 跨天（failDay 不是今天）→ null
  assert.equal(nextDigestRetryAt({ ...base, failDay: String(localDayStart(failAt - 86_400_000, TZ)) }), null);
});

test("nextDigestRetryAt：周报按本周发送时间与通道判断", () => {
  const failAt = Date.UTC(2026, 9, 26, 14, 0, 0); // 周一 22:00（UTC+8）
  const now = failAt + 15 * 60_000;
  const base = {
    kind: "weekly" as const,
    now,
    timezone: TZ,
    digestHour: 22,
    digestWeekday: 0,
    weeklyHour: 22,
    lastSentAt: null as number | null,
    lastAttemptAt: failAt,
    failDay: String(localDayStart(now, TZ)),
    failCount: 1,
    maxAttemptsPerDay: 6,
    retryMs: 10 * 60_000,
    hasChannel: true,
  };
  assert.equal(nextDigestRetryAt(base), now + 1_000);
  assert.equal(nextDigestRetryAt({ ...base, weeklyHour: 23 }), null);
  assert.equal(nextDigestRetryAt({ ...base, hasChannel: false }), null);
});

test("日报失败日志：原因不变不重复写，达到当天上限时必写最终放弃日志", () => {
  // 原因没变：普通次数不重复刷屏；第 6 次（达上限）必须记录
  assert.equal(
    shouldLogDigestFailure({ prev: 2, lastLoggedReason: "网络错误", reason: "网络错误", maxAttemptsPerDay: 6 }),
    false,
  );
  assert.equal(
    shouldLogDigestFailure({ prev: 2, lastLoggedReason: "网络错误", reason: "换了原因", maxAttemptsPerDay: 6 }),
    true,
  );
  assert.equal(
    shouldLogDigestFailure({ prev: 6, lastLoggedReason: "网络错误", reason: "网络错误", maxAttemptsPerDay: 6 }),
    true,
    "达到上限时即使失败原因没变也要写最终日志",
  );
  assert.equal(
    shouldLogDigestFailure({ prev: 7, lastLoggedReason: "网络错误", reason: "网络错误", maxAttemptsPerDay: 6 }),
    false,
    "超过上限后不重复写放弃日志",
  );
  assert.equal(
    digestFailureMessage({
      kind: "digest",
      prev: 6,
      reason: "网络错误",
      maxAttemptsPerDay: 6,
      retryMs: 10 * 60_000,
    }),
    "日报发送失败（第 6 次，当天重试已达上限，不再自动重试）：网络错误",
  );
  assert.match(
    digestFailureMessage({
      kind: "weekly",
      prev: 2,
      reason: "超时",
      maxAttemptsPerDay: 6,
      retryMs: 10 * 60_000,
    }),
    /周报发送失败（第 2 次，10 分钟后重试）：超时/,
  );
});
