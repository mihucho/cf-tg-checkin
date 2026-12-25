/** 编排链路：executeTask → processTaskMetrics → Store → 告警通知（真实 Store + 内存 SQLite） */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "./harness.ts";
import { Store } from "../backend/db.ts";
import { TgAgent } from "../backend/agent.ts";
import { processTaskMetrics } from "../backend/metrics.ts";
import { normalizeTaskInput } from "../backend/task.ts";
import { localDayStart } from "../backend/schedule/time.ts";
import { weekStart } from "../backend/notify/digest.ts";
import { executeTask } from "../backend/telegram/executor.ts";
import type { ExtractRule, Task, TaskInput } from "../backend/types.ts";

class MemorySqlStorage {
  readonly db = new DatabaseSync(":memory:");

  exec(query: string, ...bindings: unknown[]) {
    const trimmed = query.trim();
    if (/^(SELECT|WITH|PRAGMA)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
      const stmt = this.db.prepare(query);
      const rows = stmt.all(...(bindings as never[]));
      return { toArray: () => rows };
    }
    const stmt = this.db.prepare(query);
    if (bindings.length) stmt.run(...(bindings as never[]));
    else stmt.run();
    return { toArray: () => [] };
  }

  get databaseSize() {
    return 0;
  }
}

function fakeTelegramClient(replyText: string) {
  const history: Array<{ id: number; out: boolean; message: string }> = [
    { id: 100, out: false, message: "旧消息" },
  ];
  let sends = 0;
  return {
    async getMessages() {
      return history.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      sends += 1;
      const id = 100 + sends * 2 - 1;
      history.push({ id, out: true, message: params.message });
      history.push({ id: id + 1, out: false, message: replyText });
      return { id };
    },
    async deleteMessages() {
      return undefined;
    },
    get connected() {
      return true;
    },
  };
}

const RULE_SCORE: ExtractRule = {
  id: "r_score",
  name: "积分",
  kind: "number",
  pattern: "当前积分[：:]\\s*([\\d,]+)",
  unit: "分",
  alert: { onChange: true, thresholdAbove: 1500, thresholdBelow: null, deltaAtLeast: 100 },
};

const RULE_LEVEL: ExtractRule = {
  id: "r_level",
  name: "等级",
  kind: "text",
  pattern: "等级[：:]\\s*(\\S+)",
};

function makeInput(): TaskInput {
  return {
    name: "编排测试",
    enabled: true,
    target: { kind: "user", id: "a_bot", username: "a_bot", peerKind: "bot" },
    threadId: null,
    schedule: { kind: "daily", time: "09:30" },
    steps: [{ type: "text", text: "签到" }],
    successKeywords: [],
    timeoutSeconds: 5,
    stepDelaySeconds: 0,
    deleteAfterSeconds: 0,
    cleanupPrevious: false,
    extractRules: [RULE_SCORE, RULE_LEVEL],
    source: "ui",
  } as TaskInput;
}

async function runOnce(
  store: Store,
  task: Task,
  replyText: string,
  options: {
    subscriptions: { changed: boolean; threshold: boolean };
    notify: (
      type: "metric_changed" | "metric_threshold",
      payload: { title: string; text: string; task: Task },
      opts: { throttleKey: string; deadline?: number },
    ) => Promise<boolean>;
    now: () => number;
  },
) {
  const outcome = await executeTask(fakeTelegramClient(replyText) as never, task, {
    entity: { id: 1, username: "a_bot", className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 30,
    stepWaitMs: 250,
  });
  assert.equal(outcome.ok, true, outcome.detail);
  return processTaskMetrics(
    task,
    [
      {
        targetKey: "a_bot#",
        targetLabel: "@a_bot",
        cancelled: outcome.cancelled,
        replies: outcome.replies,
      },
    ],
    {
      store,
      subscriptions: options.subscriptions,
      logId: null,
      notify: options.notify,
      now: options.now,
    },
  );
}

test("编排链路：executeTask 回复 → 指标落库 → 订阅兜底/共享节流 → 删除级联", async () => {
  const store = new Store(new MemorySqlStorage() as unknown as SqlStorage);
  let clock = 1_800_000_000_000;
  const task = store.createTask(normalizeTaskInput(makeInput()), clock, null);
  const calls: Array<{ type: string; throttleKey: string; text: string }> = [];
  const throttle = new Map<string, number>();
  const notify = async (
    type: "metric_changed" | "metric_threshold",
    payload: { title: string; text: string; task: Task },
    options: { throttleKey: string; deadline?: number },
  ) => {
    calls.push({ type, throttleKey: options.throttleKey, text: payload.text });
    const last = throttle.get(options.throttleKey) ?? 0;
    if (last && clock - last < 3600_000) return false;
    throttle.set(options.throttleKey, clock);
    return true;
  };
  const sharedKey = `notify:metric_alert:task:${task.id}:rule:r_score:at`;

  // 第一次：1000，低于阈值且没有上一次值 → 不告警；等级规则未命中 → 写入提取日志行，但不影响指标落库
  const first = await runOnce(store, task, "签到成功\n当前积分：1,000", {
    subscriptions: { changed: true, threshold: true },
    notify,
    now: () => clock,
  });
  assert.equal(first.matched, 1);
  assert.equal(first.failed, 1);
  assert.equal(first.alerts.length, 0);
  assert.equal(store.listMetrics({ taskId: task.id, ruleId: "r_score" }).length, 1);
  assert.equal(store.listMetrics({ taskId: task.id, ruleId: "r_score" })[0].valueNum, 1000);
  assert.ok(
    first.logLines.some((line) => line.includes("「积分」= 1000 分") && line.includes("当前积分：1,000")),
  );
  const metricFailLine = first.logLines.find(
    (line) => line.includes("「等级」") && line.includes("【失败】"),
  );
  assert.ok(metricFailLine);
  assert.match(metricFailLine, /检查了 1 条回复/);
  assert.equal(store.listLogs({ taskId: task.id }).length, 0, "提取过程与结果由调用方并入执行日志，不单独写系统日志");

  // 第二次：2000 同时命中变化 + 阈值，但用户只订阅 metric_changed → 回退发变化告警
  clock += 1_000;
  const second = await runOnce(store, task, "签到成功\n当前积分：2,000", {
    subscriptions: { changed: true, threshold: false },
    notify,
    now: () => clock,
  });
  assert.equal(second.alerts.length, 1);
  assert.equal(second.alerts[0].type, "metric_changed");
  assert.equal(second.alerts[0].delivered, true);
  assert.equal(second.alerts[0].throttleKey, sharedKey);
  assert.equal(calls[calls.length - 1].type, "metric_changed");

  // 第三次：3000 同时在 1 小时窗口内，且两类都订阅 → 优先阈值，但共享节流桶压下（不重复发）
  clock += 2_000;
  const third = await runOnce(store, task, "签到成功\n当前积分：3,000", {
    subscriptions: { changed: true, threshold: true },
    notify,
    now: () => clock,
  });
  assert.equal(third.alerts.length, 1);
  assert.equal(third.alerts[0].type, "metric_threshold");
  assert.equal(third.alerts[0].delivered, false, "共用节流键，1 小时内只发一条");
  assert.equal(third.alerts[0].throttleKey, sharedKey);
  assert.equal(calls[calls.length - 1].type, "metric_threshold");
  assert.ok(
    third.logLines.some(
      (line) => line.includes("「积分」：") && line.includes("（未通知）【阈值告警】"),
    ),
  );

  // 第四次：超过 1 小时，只订阅阈值 → 发阈值告警（优先阈值）
  clock += 3_700_000;
  const fourth = await runOnce(store, task, "签到成功\n当前积分：4,000", {
    subscriptions: { changed: false, threshold: true },
    notify,
    now: () => clock,
  });
  assert.equal(fourth.alerts.length, 1);
  assert.equal(fourth.alerts[0].type, "metric_threshold");
  assert.equal(fourth.alerts[0].delivered, true);

  // 告警结果同样并入执行日志行，不单独写系统日志
  assert.ok(
    fourth.logLines.some(
      (line) => line.includes("「积分」：") && line.includes("（已通知）【阈值告警】"),
    ),
  );
  assert.ok(second.logLines.some((line) => line.includes("【变化告警】")));
  assert.equal(store.listLogs({ taskId: task.id }).length, 0);

  // 多目标按 target_key 分开落库，提取日志行带目标前缀便于区分
  const multi = await processTaskMetrics(
    task,
    [
      {
        targetKey: "a_bot#",
        targetLabel: "@a_bot",
        replies: [{ stepIndex: 0, text: "当前积分：1,200", at: clock }],
      },
      {
        targetKey: "b_bot#",
        targetLabel: "@b_bot",
        replies: [{ stepIndex: 0, text: "当前积分：2,500", at: clock }],
      },
    ],
    {
      store,
      subscriptions: { changed: false, threshold: false },
      logId: null,
      notify,
      now: () => clock,
    },
  );
  assert.equal(multi.matched, 2);
  assert.ok(
    multi.logLines.some((line) => line.startsWith("· [@b_bot] 「积分」= 2500 分")),
    "多目标时提取日志行带目标前缀",
  );
  const bMetrics = store.listMetrics({ taskId: task.id, targetKey: "b_bot#", ruleId: "r_score" });
  assert.equal(bMetrics.length, 1);
  assert.equal(bMetrics[0].valueNum, 2500);

  // 删除任务级联清理真实 Store 里的指标与日志
  assert.ok(store.listMetrics({ taskId: task.id }).length > 0);
  store.deleteTask(task.id);
  assert.equal(store.listMetrics({ taskId: task.id }).length, 0);
  assert.equal(store.listLogs({ taskId: task.id }).length, 0);
  assert.equal(store.getTask(task.id), null);
});

test("编排链路：预算跳过目标不产生提取失败日志", async () => {
  const store = new Store(new MemorySqlStorage() as unknown as SqlStorage);
  const clock = 1_800_000_000_000;
  const task = store.createTask(normalizeTaskInput(makeInput()), clock, null);
  const summary = await processTaskMetrics(
    task,
    [
      {
        targetKey: "b_bot#",
        targetLabel: "@b_bot",
        skipped: true,
        replies: [],
      },
    ],
    {
      store,
      subscriptions: { changed: false, threshold: false },
      logId: null,
      notify: async () => false,
      now: () => clock,
    },
  );
  assert.equal(summary.failed, 0);
  assert.equal(summary.matched, 0);
  assert.equal(summary.logLines.length, 0);
  assert.equal(store.listLogs({ taskId: task.id }).length, 0);
});


test("Store 指标聚合：超过 listMetrics 5000 点上限仍覆盖完整区间求和", () => {
  const store = new Store(new MemorySqlStorage() as unknown as SqlStorage);
  const total = 5005;
  for (let i = 1; i <= total; i += 1) {
    store.insertMetric({
      taskId: 18,
      targetKey: "group_a#",
      ruleId: "r_sum",
      ruleName: "积分",
      valueNum: i,
      valueText: null,
      raw: null,
      at: 1_000 + i,
      logId: null,
    });
  }
  store.insertMetric({
    taskId: 18,
    targetKey: "group_b#",
    ruleId: "r_sum",
    ruleName: "积分",
    valueNum: 7,
    valueText: null,
    raw: null,
    at: 2_000,
    logId: null,
  });
  store.insertMetric({
    taskId: 18,
    targetKey: "group_b#",
    ruleId: "r_sum",
    ruleName: "积分",
    valueNum: 8,
    valueText: null,
    raw: null,
    at: 2_001,
    logId: null,
  });

  assert.equal(store.countMetrics(0, 9_999_999), total + 2, "区间计数不受列表 limit 影响");
  assert.equal(store.listMetrics({ since: 0, until: 9_999_999 }).length, 5000, "旧列表接口截断在 5000 点");

  const groups = store.metricDigestGroups(0, 9_999_999);
  assert.equal(groups.length, 2);
  const groupA = groups.find((group) => group.latest.targetKey === "group_a#")!;
  assert.equal(groupA.latest.valueNum, total, "最新值取区间内最后一条");
  assert.equal(groupA.numericCount, total);
  assert.equal(groupA.sum, (total * (total + 1)) / 2, "求和覆盖完整区间，不受 5000 点截断");
  const groupB = groups.find((group) => group.latest.targetKey === "group_b#")!;
  assert.equal(groupB.latest.valueNum, 8);
  assert.equal(groupB.sum, 15);

  const sums = store.metricGroupSums();
  assert.equal(sums.find((row) => row.targetKey === "group_a#")?.sum, (total * (total + 1)) / 2);
  const todaySums = store.metricGroupSums({ since: 2_000, until: 2_000 });
  assert.equal(todaySums.find((row) => row.targetKey === "group_b#")?.sum, 7);
});


test("阈值依据：当日累计跨多次提取与跨本地日分别判定，告警文案写清口径", async () => {
  const store = new Store(new MemorySqlStorage() as unknown as SqlStorage);
  const daySumRule: ExtractRule = {
    id: "r_day_sum",
    name: "积分",
    kind: "number",
    pattern: "积分[：:]\\s*(\\d+)",
    aggregate: "sum",
    thresholdBasis: "day",
    unit: "分",
    alert: { onChange: false, thresholdAbove: 100, thresholdBelow: null, deltaAtLeast: null },
  };
  const taskInput = { ...makeInput(), extractRules: [daySumRule] };
  const task = store.createTask(normalizeTaskInput(taskInput), 1_000, null);
  const notifications: Array<{ type: string; text: string }> = [];
  const notify = async (
    type: "metric_changed" | "metric_threshold",
    payload: { text: string },
  ) => {
    notifications.push({ type, text: payload.text });
    return true;
  };
  const runAt = async (text: string, at: number) =>
    processTaskMetrics(
      task,
      [{ targetKey: "a_bot#", targetLabel: "@a_bot", replies: [{ stepIndex: 0, text, at }] }],
      {
        store,
        subscriptions: { changed: true, threshold: true },
        logId: null,
        notify,
        now: () => at,
        timezone: 8,
      },
    );

  // UTC+8 本地日 10/24：23:00 60 分（未超）、23:30 50 分（当日累计 110 > 100 触发）
  const t1 = Date.UTC(2026, 9, 24, 15, 0);
  const t2 = Date.UTC(2026, 9, 24, 15, 30);
  const first = await runAt("积分：60", t1);
  assert.equal(first.alerts.length, 0);
  assert.ok(
    first.logLines.some((line) => line.includes("「积分」= 60 分（累计，本次 +60 分")),
    "累计求和规则日志默认展示累计总额与本次增量",
  );
  const second = await runAt("积分：50", t2);
  assert.equal(second.alerts.length, 1);
  assert.equal(second.alerts[0].type, "metric_threshold");
  assert.ok(
    second.logLines.some((line) => line.includes("「积分」= 110 分（累计，本次 +50 分")),
    "第二次提取日志显示累计 110 分",
  );
  assert.match(notifications.at(-1)?.text ?? "", /当日累计：110 分（高于上限 100 分），累计总数：110 分/);

  // 跨本地日：UTC 16:30 = 北京时间次日 00:30，累计从 20 重新开始，不应触发
  const t3 = Date.UTC(2026, 9, 24, 16, 30);
  const third = await runAt("积分：20", t3);
  assert.equal(third.alerts.length, 0);
  // 同一本地日再 +90，累计 110 再次触发
  const t4 = Date.UTC(2026, 9, 24, 17, 0);
  const fourth = await runAt("积分：90", t4);
  assert.equal(fourth.alerts.length, 1);
  assert.equal(fourth.alerts[0].type, "metric_threshold");
  assert.match(notifications.at(-1)?.text ?? "", /当日累计：110 分（高于上限 100 分），累计总数：220 分/);
  assert.doesNotMatch(notifications.at(-1)?.text ?? "", /今日新增/, "当日累计口径不重复列出今日新增");
});

test("阈值依据：单次提取值默认行为不变，变化告警不受 thresholdBasis 影响", async () => {
  const store = new Store(new MemorySqlStorage() as unknown as SqlStorage);
  const singleRule: ExtractRule = {
    id: "r_single",
    name: "积分",
    kind: "number",
    pattern: "积分[：:]\\s*(\\d+)",
    aggregate: "sum",
    unit: "分",
    alert: { onChange: false, thresholdAbove: 100, thresholdBelow: null, deltaAtLeast: null },
  };
  const task = store.createTask(
    normalizeTaskInput({ ...makeInput(), extractRules: [singleRule] }),
    1_000,
    null,
  );
  const notifications: Array<{ type: string; text: string }> = [];
  const notify = async (type: "metric_changed" | "metric_threshold", payload: { text: string }) => {
    notifications.push({ type, text: payload.text });
    return true;
  };
  const runAt = async (text: string, at: number) =>
    processTaskMetrics(
      task,
      [{ targetKey: "a_bot#", targetLabel: "@a_bot", replies: [{ stepIndex: 0, text, at }] }],
      {
        store,
        subscriptions: { changed: true, threshold: true },
        logId: null,
        notify,
        now: () => at,
        timezone: 8,
      },
    );
  const base = Date.UTC(2026, 9, 24, 2, 0);
  assert.equal((await runAt("积分：60", base)).alerts.length, 0);
  assert.equal((await runAt("积分：50", base + 1000)).alerts.length, 0, "单次 50 未超限，不按累计 110 判");
  const hit = await runAt("积分：120", base + 2000);
  assert.equal(hit.alerts.length, 1);
  assert.match(
    notifications.at(-1)?.text ?? "",
    /本次提取：120 分（高于上限 100 分），累计总数：230 分，今日新增：230 分/,
  );

  // 变化告警：当日累计规则也按单次值变化判定
  const changeStore = new Store(new MemorySqlStorage() as unknown as SqlStorage);
  const changeRule: ExtractRule = {
    id: "r_change",
    name: "积分",
    kind: "number",
    pattern: "积分[：:]\\s*(\\d+)",
    aggregate: "sum",
    thresholdBasis: "day",
    unit: "分",
    alert: { onChange: true, thresholdAbove: 1000, thresholdBelow: null, deltaAtLeast: 0 },
  };
  const changeTask = changeStore.createTask(
    normalizeTaskInput({ ...makeInput(), extractRules: [changeRule] }),
    1_000,
    null,
  );
  const changeMessages: Array<{ type: string; text: string }> = [];
  const changeNotify = async (type: "metric_changed" | "metric_threshold", payload: { text: string }) => {
    changeMessages.push({ type, text: payload.text });
    return true;
  };
  const runChange = async (text: string, at: number) =>
    processTaskMetrics(
      changeTask,
      [{ targetKey: "a_bot#", targetLabel: "@a_bot", replies: [{ stepIndex: 0, text, at }] }],
      {
        store: changeStore,
        subscriptions: { changed: true, threshold: true },
        logId: null,
        notify: changeNotify,
        now: () => at,
        timezone: 8,
      },
    );
  await runChange("积分：10", base);
  const changed = await runChange("积分：20", base + 1000);
  assert.equal(changed.alerts.length, 1);
  assert.equal(changed.alerts[0].type, "metric_changed");
  assert.match(
    changeMessages.at(-1)?.text ?? "",
    /当前值 20 分（上次 10 分，变化 \+10 分），累计总数：30 分，今日新增：30 分/,
  );
  assert.doesNotMatch(changeMessages.at(-1)?.text ?? "", /当日累计/);
});


test("Store 告警计数：统计执行日志 detail 里的已通知告警行，并兼容旧系统日志", () => {
  const store = new Store(new MemorySqlStorage() as unknown as SqlStorage);
  const now = 1_800_000_000_000;
  store.addLog({
    taskId: null,
    taskName: null,
    at: now,
    ok: true,
    level: "info",
    message: "签到成功",
    detail: [
      "▶ 数据提取",
      "· 「积分」= 10 分",
      "! 「积分」：当前值 10 分（上次 5 分，变化 +5 分）（已通知）【变化告警】",
      "! [@b_bot] 「积分」：本次提取：20 分（未通知）【阈值告警】",
      "! 「等级」：本次提取：30 分（已通知）【阈值告警】",
    ].join("\n"),
    source: "auto",
  });
  store.addLog({
    taskId: null,
    taskName: null,
    at: now - 1000,
    ok: false,
    level: "warn",
    message: "指标阈值告警：规则「积分」",
    detail: "旧版告警正文",
    source: "system",
  });
  assert.equal(store.countMetricAlertLogsSince(now - 86_400_000), 3);
  assert.equal(store.countMetricAlertLogsSince(now + 1), 0);
});

test("Agent 摘要统计：sum 规则的累计总数、本周新增、今日新增来自 Store 全量聚合", async () => {
  const storage = new MemorySqlStorage();
  const store = new Store(storage as unknown as SqlStorage);
  const now = Date.UTC(2026, 11, 23, 12, 0, 0); // UTC 周三中午
  const sumRule: ExtractRule = {
    id: "r_sum",
    name: "积分",
    kind: "number",
    pattern: "积分[：:]\\s*(\\d+)",
    aggregate: "sum",
    unit: "分",
  };
  const task = store.createTask(
    normalizeTaskInput({ ...makeInput(), extractRules: [sumRule] }),
    now - 1000,
    null,
  );
  const insert = (valueNum: number, at: number) =>
    store.insertMetric({
      taskId: task.id,
      targetKey: "a_bot#",
      ruleId: "r_sum",
      ruleName: "积分",
      valueNum,
      valueText: null,
      raw: String(valueNum),
      at,
      logId: null,
    });
  insert(15, Date.UTC(2026, 11, 23, 10, 0, 0)); // 今日（本周）
  insert(100, Date.UTC(2026, 11, 22, 10, 0, 0)); // 昨天（本周）
  insert(200, Date.UTC(2026, 11, 20, 10, 0, 0)); // 上周
  assert.equal(store.countMetrics(0, now), 3);

  const ctx = {
    storage: {
      sql: storage,
      getAlarm: async () => null,
      setAlarm: async () => undefined,
      deleteAlarm: async () => undefined,
    },
  };
  const agent = new TgAgent(ctx as never, {} as never) as unknown as {
    dailyDigestMetrics: (now: number, dayStart: number, tasks: Task[]) => {
      items: Array<{ total?: string; today?: string; value: string }>;
    } | undefined;
    weeklyDigestMetrics: (
      now: number,
      thisWeek: number,
      lastWeek: number,
      tasks: Task[],
      timezone: number,
    ) => {
      items: Array<{ total?: string; today?: string; value: string; previous?: string; change?: string }>;
    } | undefined;
  };
  const todayStart = localDayStart(now, 0);
  const daily = agent.dailyDigestMetrics(now, todayStart, [task]);
  assert.ok(daily);
  assert.equal(daily.items[0].total, "315 分");
  assert.equal(daily.items[0].today, "15 分");
  assert.equal(daily.items[0].value, "15 分");

  const thisWeek = weekStart(now, 0);
  const weekly = agent.weeklyDigestMetrics(now, thisWeek, thisWeek - 7 * 86_400_000, [task], 0);
  assert.ok(weekly);
  assert.equal(weekly.items[0].total, "315 分");
  assert.equal(weekly.items[0].value, "115 分");
  assert.equal(weekly.items[0].today, "15 分");
  assert.equal(weekly.items[0].previous, "200 分");
  assert.equal(weekly.items[0].change, "-85 分");
});
