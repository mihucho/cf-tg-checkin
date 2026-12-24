/** 日报时间 + 内容 + 通知类型目录 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import {
  buildDigest,
  buildDigestMetricItems,
  buildDigestMetricItemsFromGroups,
  buildWeeklyDigest,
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
import type { ExtractRule, LogEntry, MetricPoint, Task } from "../backend/types.ts";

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


test("buildDigest：追加当天指标与监控摘要", () => {
  const content = buildDigest(
    {
      ok: 2,
      fail: 0,
      failedTasks: [],
      totalTasks: 3,
      enabledTasks: 3,
      nextRunAt: null,
      metrics: {
        count: 3,
        alerts: 1,
        items: [
          { taskId: 1, taskName: "每日签到", ruleId: "r_point", ruleName: "积分", targetLabel: "@group_a", value: "1200 分" },
          { taskId: 2, taskName: "群签到", ruleId: "r_level", ruleName: "等级", value: "Lv.5" },
        ],
      },
      monitors: {
        hits: 4,
        forwarded: 2,
        unforwarded: 2,
        top: [
          { name: "优惠监控", hits: 3 },
          { name: "补货监控", hits: 1 },
          { name: "第三个监控", hits: 1 },
        ],
      },
    },
    { timezone: TZ, now: NOW },
  );
  assert.match(content.text, /执行 2 次：成功 2 · 失败 0（成功率 100%）/);
  assert.match(content.text, /指标：提取 3 条 · 告警 1 次/);
  assert.match(content.text, /每日签到（#1）· 积分（@group_a）：1200 分/);
  assert.match(content.text, /群签到（#2）· 等级：Lv\.5/);
  assert.match(content.text, /监控：命中 4 次 · 已转发 2 次 · 未转发\/待核对 2 次/);
  assert.match(content.text, /监控命中最多：优惠监控（3 次）、补货监控（1 次）/);
  assert.doesNotMatch(content.text, /第三个监控/, "日报只列命中最多 2 个监控");
  assert.ok(content.card.rows.some((row) => row.label === "指标提取" && row.value === "3 条"));
  assert.ok(content.card.rows.some((row) => row.label === "监控命中" && row.value === "4 次"));
});

test("buildDigest：无指标/无监控数据时整段省略", () => {
  const empty = buildDigest(
    {
      ok: 1,
      fail: 0,
      failedTasks: [],
      totalTasks: 1,
      enabledTasks: 1,
      nextRunAt: null,
      metrics: { count: 0, alerts: 0, items: [] },
      monitors: { hits: 0, forwarded: 0, unforwarded: 0, top: [] },
    },
    { timezone: TZ, now: NOW },
  );
  assert.doesNotMatch(empty.text, /指标：/);
  assert.doesNotMatch(empty.text, /监控：/);
  const omitted = buildDigest(
    { ok: 1, fail: 0, failedTasks: [], totalTasks: 1, enabledTasks: 1, nextRunAt: null },
    { timezone: TZ, now: NOW },
  );
  assert.doesNotMatch(omitted.text, /指标：/);
  assert.doesNotMatch(omitted.text, /监控：/);
});

test("buildWeeklyDigest：本周指标对比上周、监控命中对比上周与 top 3", () => {
  const content = buildWeeklyDigest(
    {
      ok: 10,
      fail: 2,
      prevOk: 8,
      prevFail: 2,
      topFailed: [],
      totalTasks: 3,
      enabledTasks: 3,
      nextRunAt: null,
      metrics: {
        count: 5,
        items: [
          {
            taskId: 1,
            taskName: "每日签到",
            ruleId: "r_point",
            ruleName: "积分",
            value: "1500 分",
            previous: "1200 分",
            change: "+300 分",
          },
          { taskId: 2, taskName: "群签到", ruleId: "r_level", ruleName: "等级", value: "Lv.6" },
        ],
      },
      monitors: {
        hits: 3,
        forwarded: 2,
        previousHits: 5,
        previousForwarded: 4,
        top: [
          { name: "优惠监控", hits: 3, previousHits: 5 },
          { name: "补货监控", hits: 1, previousHits: 0 },
          { name: "第三个监控", hits: 1, previousHits: 2 },
          { name: "第四个监控", hits: 1, previousHits: 0 },
        ],
      },
    },
    { timezone: TZ, now: NOW },
  );
  assert.match(content.text, /指标：本周提取 5 条（涉及 2 条规则）/);
  assert.match(content.text, /每日签到（#1）· 积分：1500 分（上周 1200 分，\+300 分）/);
  assert.match(content.text, /群签到（#2）· 等级：Lv\.6/);
  assert.match(content.text, /监控：本周命中 3 次 · 已转发 2 次（上周命中 5 次 · 转发 4 次）/);
  assert.match(content.text, /监控命中最多：优惠监控（本周 3 次，上周 5 次）/);
  assert.doesNotMatch(content.text, /第四个监控/, "周报只列命中最多 3 个监控");
  assert.ok(content.card.rows.some((row) => row.label === "本周指标" && row.value === "5 条"));
  assert.ok(content.card.rows.some((row) => row.label === "本周监控命中" && row.value === "3 次"));
});

test("buildWeeklyDigest：无本周指标且两周无监控命中时省略对应段落", () => {
  const content = buildWeeklyDigest(
    {
      ok: 1,
      fail: 0,
      prevOk: 0,
      prevFail: 0,
      topFailed: [],
      totalTasks: 1,
      enabledTasks: 1,
      nextRunAt: null,
      metrics: { count: 0, items: [] },
      monitors: { hits: 0, forwarded: 0, previousHits: 0, previousForwarded: 0, top: [] },
    },
    { timezone: TZ, now: NOW },
  );
  assert.doesNotMatch(content.text, /指标：/);
  assert.doesNotMatch(content.text, /监控：/);
});


test("指标摘要：不同任务的同名规则分别列出并带任务 ID", () => {
  const content = buildDigest(
    {
      ok: 2,
      fail: 0,
      failedTasks: [],
      totalTasks: 2,
      enabledTasks: 2,
      nextRunAt: null,
      metrics: {
        count: 2,
        items: [
          { taskId: 11, taskName: "每日签到", ruleId: "r1", ruleName: "积分", value: "100 分" },
          { taskId: 22, taskName: "每日签到", ruleId: "r1", ruleName: "积分", value: "200 分" },
        ],
      },
    },
    { timezone: TZ, now: NOW },
  );
  assert.match(content.text, /每日签到（#11）· 积分：100 分/);
  assert.match(content.text, /每日签到（#22）· 积分：200 分/);
  assert.equal(content.text.split("每日签到（#").length - 1, 2, "同名规则不会被合并");
});

test("周报指标：同名规则按任务 + 目标各自对比，跨任务同名规则算不同规则", () => {
  const content = buildWeeklyDigest(
    {
      ok: 3,
      fail: 0,
      prevOk: 2,
      prevFail: 0,
      topFailed: [],
      totalTasks: 3,
      enabledTasks: 3,
      nextRunAt: null,
      metrics: {
        count: 5,
        items: [
          {
            taskId: 1,
            taskName: "每日签到",
            ruleId: "r_point",
            ruleName: "积分",
            targetLabel: "@group_a",
            value: "1500 分",
            previous: "1200 分",
            change: "+300 分",
          },
          {
            taskId: 1,
            taskName: "每日签到",
            ruleId: "r_point",
            ruleName: "积分",
            targetLabel: "@group_b",
            value: "800 分",
            previous: "900 分",
            change: "-100 分",
          },
          {
            taskId: 2,
            taskName: "群签到",
            ruleId: "r_point",
            ruleName: "积分",
            value: "50 分",
            previous: "40 分",
            change: "+10 分",
          },
        ],
      },
    },
    { timezone: TZ, now: NOW },
  );
  // 任务 1 的同一规则两个目标只算 1 条；任务 2 的同名规则单独算 1 条
  assert.match(content.text, /指标：本周提取 5 条（涉及 2 条规则）/);
  assert.match(content.text, /每日签到（#1）· 积分（@group_a）：1500 分（上周 1200 分，\+300 分）/);
  assert.match(content.text, /每日签到（#1）· 积分（@group_b）：800 分（上周 900 分，-100 分）/);
  assert.match(content.text, /群签到（#2）· 积分：50 分（上周 40 分，\+10 分）/);
});


/* ------------------------------------------------ 统计方式 aggregate（取最新值 / 累计求和） */

function metricTask(id: number, name: string, rules: ExtractRule[], multiTarget = false): Task {
  return {
    id,
    name,
    target: { kind: "user", id: "group_a", username: "group_a" },
    targets: multiTarget
      ? [
          { kind: "user", id: "group_a", username: "group_a" },
          { kind: "user", id: "group_b", username: "group_b" },
        ]
      : undefined,
    extractRules: rules,
  } as unknown as Task;
}

function metricPoint(input: {
  taskId: number;
  targetKey?: string;
  ruleId?: string;
  ruleName?: string;
  valueNum?: number | null;
  valueText?: string | null;
  at: number;
}): MetricPoint {
  return {
    id: 0,
    taskId: input.taskId,
    targetKey: input.targetKey ?? "group_a#",
    ruleId: input.ruleId ?? "r_add",
    ruleName: input.ruleName ?? "积分",
    valueNum: input.valueNum ?? null,
    valueText: input.valueText ?? null,
    raw: null,
    at: input.at,
    logId: null,
  };
}

const sumRule: ExtractRule = {
  id: "r_add",
  name: "积分",
  kind: "number",
  pattern: "(\\d+)",
  aggregate: "sum",
  unit: "分",
};

const totalRule: ExtractRule = {
  id: "r_total",
  name: "总积分",
  kind: "number",
  pattern: "(\\d+)",
  unit: "分",
};

test("累计求和规则：日报按区间求和并显示累计总数与今日新增", () => {
  const task = metricTask(18, "每日签到", [sumRule]);
  const points = [
    metricPoint({ taskId: 18, valueNum: 10, at: NOW - 3000 }),
    metricPoint({ taskId: 18, valueNum: 20, at: NOW - 2000 }),
    metricPoint({ taskId: 18, valueNum: 15, at: NOW - 1000 }),
  ];
  const items = buildDigestMetricItems({ current: points, tasks: [task] });
  assert.equal(items.length, 1);
  assert.equal(items[0].aggregate, "sum");
  assert.equal(items[0].value, "45 分");
  const content = buildDigest(
    {
      ok: 3,
      fail: 0,
      failedTasks: [],
      totalTasks: 1,
      enabledTasks: 1,
      nextRunAt: null,
      metrics: { count: 3, items },
    },
    { timezone: TZ, now: NOW },
  );
  assert.match(content.text, /每日签到（#18）· 积分： 45 分 \+45/);
  assert.match(content.text, /指标：提取 3 条/);
});

test("累计求和规则：周报本周求和并与上周求和对比，无上周数据时不凑对比", () => {
  const task = metricTask(18, "每日签到", [sumRule]);
  const current = [
    metricPoint({ taskId: 18, valueNum: 40, at: NOW - 2000 }),
    metricPoint({ taskId: 18, valueNum: 80, at: NOW - 1000 }),
  ];
  const previous = [
    metricPoint({ taskId: 18, valueNum: 30, at: NOW - 8 * 86_400_000 }),
    metricPoint({ taskId: 18, valueNum: 60, at: NOW - 7 * 86_400_000 }),
  ];
  const items = buildDigestMetricItems({
    current,
    previous,
    tasks: [task],
    includePrevious: true,
  });
  assert.equal(items[0].value, "120 分");
  assert.equal(items[0].previous, "90 分");
  assert.equal(items[0].change, "+30 分");
  const content = buildWeeklyDigest(
    {
      ok: 2,
      fail: 0,
      prevOk: 2,
      prevFail: 0,
      topFailed: [],
      totalTasks: 1,
      enabledTasks: 1,
      nextRunAt: null,
      metrics: { count: 2, items },
    },
    { timezone: TZ, now: NOW },
  );
  assert.match(content.text, /每日签到（#18）· 积分： 120 分 本周 \+120 分 今日 \+120（上周 90 分，\+30 分）/);

  const noPrev = buildDigestMetricItems({
    current,
    previous: [],
    tasks: [task],
    includePrevious: true,
  });
  assert.equal(noPrev[0].previous, undefined);
  assert.equal(noPrev[0].change, undefined);
  const noPrevContent = buildWeeklyDigest(
    {
      ok: 2,
      fail: 0,
      prevOk: 0,
      prevFail: 0,
      topFailed: [],
      totalTasks: 1,
      enabledTasks: 1,
      nextRunAt: null,
      metrics: { count: 2, items: noPrev },
    },
    { timezone: TZ, now: NOW },
  );
  assert.match(noPrevContent.text, /每日签到（#18）· 积分： 120 分 本周 \+120 分 今日 \+120$/m);
  assert.doesNotMatch(noPrevContent.text, /今日 \+120（上周/);
});

test("累计求和规则：同任务多目标分别求和，不混在一起", () => {
  const task = metricTask(18, "每日签到", [sumRule], true);
  const points = [
    metricPoint({ taskId: 18, targetKey: "group_a#", valueNum: 10, at: NOW - 2000 }),
    metricPoint({ taskId: 18, targetKey: "group_a#", valueNum: 20, at: NOW - 1000 }),
    metricPoint({ taskId: 18, targetKey: "group_b#", valueNum: 5, at: NOW - 2000 }),
    metricPoint({ taskId: 18, targetKey: "group_b#", valueNum: 7, at: NOW - 1000 }),
  ];
  const items = buildDigestMetricItems({
    current: points,
    tasks: [task],
    targetLabel: (_task, key) => (key.startsWith("group_a") ? "@group_a" : "@group_b"),
  });
  assert.equal(items.length, 2);
  const byTarget = Object.fromEntries(items.map((item) => [item.targetLabel, item.value]));
  assert.equal(byTarget["@group_a"], "30 分");
  assert.equal(byTarget["@group_b"], "12 分");
});

test("累计求和规则：不同任务的同名规则分别求和并带各自任务 ID", () => {
  const taskA = metricTask(11, "每日签到", [sumRule]);
  const taskB = metricTask(22, "每日签到", [sumRule]);
  const items = buildDigestMetricItems({
    current: [
      metricPoint({ taskId: 11, valueNum: 10, at: NOW - 2000 }),
      metricPoint({ taskId: 11, valueNum: 5, at: NOW - 1000 }),
      metricPoint({ taskId: 22, valueNum: 100, at: NOW - 1000 }),
    ],
    tasks: [taskA, taskB],
  });
  assert.equal(items.length, 2);
  const content = buildDigest(
    {
      ok: 3,
      fail: 0,
      failedTasks: [],
      totalTasks: 2,
      enabledTasks: 2,
      nextRunAt: null,
      metrics: { count: 3, items },
    },
    { timezone: TZ, now: NOW },
  );
  assert.match(content.text, /每日签到（#11）· 积分： 15 分 \+15/);
  assert.match(content.text, /每日签到（#22）· 积分： 100 分 \+100/);
});

test("总数规则保持取最新值，文本规则忽略 aggregate", () => {
  const task = metricTask(18, "每日签到", [
    totalRule,
    { id: "r_text", name: "等级", kind: "text", pattern: "(\\S+)", aggregate: "sum" },
  ]);
  const current = [
    metricPoint({ taskId: 18, ruleId: "r_total", ruleName: "总积分", valueNum: 10, at: NOW - 2000 }),
    metricPoint({ taskId: 18, ruleId: "r_total", ruleName: "总积分", valueNum: 30, at: NOW - 1000 }),
    metricPoint({ taskId: 18, ruleId: "r_text", ruleName: "等级", valueText: "Lv.5", at: NOW - 2000 }),
    metricPoint({ taskId: 18, ruleId: "r_text", ruleName: "等级", valueText: "Lv.6", at: NOW - 1000 }),
  ];
  const previous = [
    metricPoint({ taskId: 18, ruleId: "r_total", ruleName: "总积分", valueNum: 25, at: NOW - 8 * 86_400_000 }),
  ];
  const items = buildDigestMetricItems({
    current,
    previous,
    tasks: [task],
    includePrevious: true,
  });
  const total = items.find((item) => item.ruleId === "r_total")!;
  assert.equal(total.aggregate, undefined);
  assert.equal(total.value, "30 分", "总数取最新值而不是求和");
  assert.equal(total.previous, "25 分");
  assert.equal(total.change, "+5 分");
  const text = items.find((item) => item.ruleId === "r_text")!;
  assert.equal(text.aggregate, undefined, "文本规则忽略 aggregate");
  assert.equal(text.value, "Lv.6");
});


test("累计求和：累计总数、本周新增与今日新增分别展示（互不混用）", () => {
  const task = metricTask(18, "每日签到", [sumRule]);
  const latest = metricPoint({ taskId: 18, valueNum: 120, at: NOW - 1000 });
  const currentGroups = [
    { latest, sum: 120, numericCount: 3, lifetimeSum: 320, todaySum: 15 },
  ];
  const items = buildDigestMetricItemsFromGroups({ current: currentGroups, tasks: [task] });
  assert.equal(items[0].total, "320 分");
  assert.equal(items[0].value, "120 分");
  assert.equal(items[0].today, "15 分");
  const weeklyNoPrev = buildWeeklyDigest(
    {
      ok: 3,
      fail: 0,
      prevOk: 0,
      prevFail: 0,
      topFailed: [],
      totalTasks: 1,
      enabledTasks: 1,
      nextRunAt: null,
      metrics: { count: 3, items },
    },
    { timezone: TZ, now: NOW },
  );
  assert.match(weeklyNoPrev.text, /每日签到（#18）· 积分： 320 分 本周 \+120 分 今日 \+15$/m);

  const prevLatest = metricPoint({ taskId: 18, valueNum: 90, at: NOW - 8 * 86_400_000 });
  const withPrev = buildDigestMetricItemsFromGroups({
    current: currentGroups,
    previous: [{ latest: prevLatest, sum: 90, numericCount: 2, lifetimeSum: 230, todaySum: 10 }],
    tasks: [task],
    includePrevious: true,
  });
  assert.equal(withPrev[0].previous, "90 分");
  assert.equal(withPrev[0].change, "+30 分");
  const weeklyPrev = buildWeeklyDigest(
    {
      ok: 3,
      fail: 0,
      prevOk: 2,
      prevFail: 0,
      topFailed: [],
      totalTasks: 1,
      enabledTasks: 1,
      nextRunAt: null,
      metrics: { count: 3, items: withPrev },
    },
    { timezone: TZ, now: NOW },
  );
  assert.match(
    weeklyPrev.text,
    /每日签到（#18）· 积分： 320 分 本周 \+120 分 今日 \+15（上周 90 分，\+30 分）/,
  );

  const dailyItems = buildDigestMetricItemsFromGroups({
    current: [{ latest: metricPoint({ taskId: 18, valueNum: 15, at: NOW - 1000 }), sum: 15, numericCount: 1, lifetimeSum: 320, todaySum: 15 }],
    tasks: [task],
  });
  const daily = buildDigest(
    {
      ok: 1,
      fail: 0,
      failedTasks: [],
      totalTasks: 1,
      enabledTasks: 1,
      nextRunAt: null,
      metrics: { count: 1, items: dailyItems },
    },
    { timezone: TZ, now: NOW },
  );
  assert.match(daily.text, /每日签到（#18）· 积分： 320 分 \+15/);

  const zeroItems = buildDigestMetricItemsFromGroups({
    current: [{ latest, sum: 120, numericCount: 3, lifetimeSum: 320, todaySum: 0 }],
    tasks: [task],
  });
  const zeroDaily = buildDigest(
    {
      ok: 1,
      fail: 0,
      failedTasks: [],
      totalTasks: 1,
      enabledTasks: 1,
      nextRunAt: null,
      metrics: { count: 1, items: zeroItems },
    },
    { timezone: TZ, now: NOW },
  );
  assert.match(zeroDaily.text, /每日签到（#18）· 积分： 320 分 \+0/);

  const negativeItems = buildDigestMetricItemsFromGroups({
    current: [{ latest, sum: -5, numericCount: 1, lifetimeSum: 315, todaySum: -5 }],
    tasks: [task],
  });
  const negativeDaily = buildDigest(
    {
      ok: 1,
      fail: 0,
      failedTasks: [],
      totalTasks: 1,
      enabledTasks: 1,
      nextRunAt: null,
      metrics: { count: 1, items: negativeItems },
    },
    { timezone: TZ, now: NOW },
  );
  assert.match(negativeDaily.text, /每日签到（#18）· 积分： 315 分 -5/);
});
