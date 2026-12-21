/** 编排链路：executeTask → processTaskMetrics → Store → 告警通知（真实 Store + 内存 SQLite） */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "./harness.ts";
import { Store } from "../backend/db.ts";
import { processTaskMetrics } from "../backend/metrics.ts";
import { normalizeTaskInput } from "../backend/task.ts";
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

  // 第一次：1000，低于阈值且没有上一次值 → 不告警；等级规则未命中 → warn 日志，但不影响指标落库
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
  const logsAfterFirst = store.listLogs({ taskId: task.id });
  const metricFailLog = logsAfterFirst.find(
    (log) => log.level === "warn" && log.message.includes("指标提取失败"),
  );
  assert.ok(metricFailLog);
  assert.equal(metricFailLog.source, "system", "提取失败日志不能伪装成任务执行记录");
  assert.equal(metricFailLog.taskId, task.id, "保留 taskId 便于任务详情定位");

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

  // 告警日志带任务关联，日志页/任务详情可定位
  const logs = store.listLogs({ taskId: task.id });
  assert.ok(logs.some((log) => log.message.includes("指标变化告警")));
  assert.ok(logs.some((log) => log.message.includes("指标阈值告警")));

  // 多目标按 target_key 分开落库
  const multi = await processTaskMetrics(
    task,
    [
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
  assert.equal(multi.matched, 1);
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
  assert.equal(
    store.listLogs({ taskId: task.id }).some((log) => log.message.includes("指标提取失败")),
    false,
  );
});
