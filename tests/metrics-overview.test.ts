/** 指标概览批量查询：多任务/多规则/多目标结果与逐组查询一致，且 SQL 次数不随分组数增长 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "./harness.ts";
import { TgAgent } from "../backend/agent.ts";
import { Store } from "../backend/db.ts";
import { normalizeTaskInput } from "../backend/task.ts";
import { roundMetric } from "../backend/metrics.ts";
import type { ExtractRule, TaskInput } from "../backend/types.ts";

const DAY = 86_400_000;

class CountingSqlStorage {
  readonly db = new DatabaseSync(":memory:");
  readonly queries: string[] = [];

  exec(query: string, ...bindings: unknown[]) {
    this.queries.push(query);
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

const SCORE_RULE: ExtractRule = {
  id: "r_score",
  name: "积分",
  kind: "number",
  pattern: "当前积分[：:]\\s*([\\d,]+)",
  unit: "分",
};

const LEVEL_RULE: ExtractRule = {
  id: "r_level",
  name: "等级",
  kind: "text",
  pattern: "等级[：:]\\s*(\\S+)",
};

function makeTaskInput(name: string, extractRules: ExtractRule[]): TaskInput {
  return {
    name,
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
    extractRules,
    source: "ui",
  } as TaskInput;
}

test("指标概览：多任务/多规则/多目标批量查询结果与逐组查询一致，SQL 次数受控", async () => {
  const storage = new CountingSqlStorage();
  const store = new Store(storage as never);
  const now = 1_800_000_000_000;
  const task1 = store.createTask(normalizeTaskInput(makeTaskInput("任务一", [SCORE_RULE, LEVEL_RULE])), now, now - DAY);
  const task2 = store.createTask(normalizeTaskInput(makeTaskInput("任务二", [SCORE_RULE])), now, now - DAY);

  const insert = (
    taskId: number,
    targetKey: string,
    rule: ExtractRule,
    at: number,
    valueNum: number | null,
    valueText: string | null = null,
    raw = "",
  ) => {
    store.insertMetric({
      taskId,
      targetKey,
      ruleId: rule.id,
      ruleName: rule.name,
      valueNum,
      valueText,
      raw,
      at,
      logId: null,
    });
  };

  // 任务一 / 规则积分 / 目标 A：最近 20 个点挤在 12 小时内（超过最近 14 点），
  // 但昨日和上周参考点仍在更早的位置，必须单独查到。
  insert(task1.id, "a_bot#", SCORE_RULE, now - 8 * DAY, 200, null, "200");
  insert(task1.id, "a_bot#", SCORE_RULE, now - DAY, 500, null, "500");
  for (let i = 0; i < 19; i += 1) {
    insert(task1.id, "a_bot#", SCORE_RULE, now - 12 * 3600_000 + i * 10 * 60_000, 1000 + i, null, String(1000 + i));
  }
  // 同 at 的两条点：id 更大的才是 latest
  insert(task1.id, "a_bot#", SCORE_RULE, now, 999, null, "999");
  insert(task1.id, "a_bot#", SCORE_RULE, now, 1020, null, "1020");

  // 任务一 / 规则积分 / 目标 B：只有昨日前的参考点，无上周参考点
  insert(task1.id, "b_bot#", SCORE_RULE, now - 2 * DAY, 10, null, "10");
  insert(task1.id, "b_bot#", SCORE_RULE, now, 20, null, "20");

  // 任务一 / 文本规则 / 目标 A：value_num 始终为 null
  insert(task1.id, "a_bot#", LEVEL_RULE, now - DAY, null, "青铜", "青铜");
  insert(task1.id, "a_bot#", LEVEL_RULE, now, null, "白银", "白银");

  // 任务二 / 规则积分 / 两个目标
  insert(task2.id, "a_bot#", SCORE_RULE, now - 3 * DAY, 50, null, "50");
  insert(task2.id, "a_bot#", SCORE_RULE, now, 80, null, "80");
  insert(task2.id, "b_bot#", SCORE_RULE, now - 9 * DAY, 30, null, "30");
  insert(task2.id, "b_bot#", SCORE_RULE, now, 60, null, "60");

  // 已删除任务遗留的孤儿分组：批量查询应返回，但概览构建时应被忽略
  insert(999_999, "ghost#", SCORE_RULE, now, 1, null, "1");

  const groups = store.metricOverviewGroups(14);
  const expectedGroups = store.metricGroups();
  assert.equal(groups.length, expectedGroups.length);
  assert.deepEqual(
    groups.map((group) => [group.taskId, group.targetKey, group.ruleId]),
    expectedGroups.map((group) => [group.taskId, group.targetKey, group.ruleId]),
  );
  for (const group of groups) {
    const latest = store.lastMetric(group.taskId, group.targetKey, group.ruleId);
    assert.ok(latest);
    assert.deepEqual(group.latest, latest, "latest 与 lastMetric 一致");
    assert.deepEqual(
      group.recent,
      store.recentMetrics(group.taskId, group.targetKey, group.ruleId, 14),
      "recent 与 recentMetrics 一致",
    );
    const dayRef = store.metricAtOrBefore(group.taskId, group.targetKey, group.ruleId, latest.at - DAY);
    const weekRef = store.metricAtOrBefore(group.taskId, group.targetKey, group.ruleId, latest.at - 7 * DAY);
    assert.equal(group.dayReferenceValueNum, dayRef?.valueNum ?? null, "24h 参考值一致");
    assert.equal(group.weekReferenceValueNum, weekRef?.valueNum ?? null, "7d 参考值一致");
  }

  const storage2 = storage;
  const ctx = {
    storage: {
      sql: storage2,
      getAlarm: async () => null,
      setAlarm: async () => undefined,
      deleteAlarm: async () => undefined,
    },
  };
  const agent = new TgAgent(ctx as never, {} as never);
  storage2.queries.length = 0;
  const response = await agent.fetch(new Request("http://do/metrics/overview"));
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    cards: Array<{
      taskId: number;
      taskName: string;
      targetKey: string;
      ruleId: string;
      ruleName: string;
      kind: string;
      aggregate: "total" | "sum";
      unit?: string;
      latest: { valueNum: number | null; valueText: string | null; raw: string | null; at: number };
      dayChange: number | null;
      weekChange: number | null;
      series: Array<{ at: number; valueNum: number | null; valueText: string | null }>;
    }>;
  };

  const taskMap = new Map([task1, task2].map((task) => [task.id, task]));
  const expectedCards = groups
    .filter((group) => taskMap.has(group.taskId))
    .map((group) => {
      const task = taskMap.get(group.taskId)!;
      const rule = task.extractRules!.find((item) => item.id === group.ruleId)!;
      const change = (previous: number | null) =>
        group.latest.valueNum === null || previous === null
          ? null
          : roundMetric(group.latest.valueNum - previous);
      return {
        taskId: task.id,
        taskName: task.name,
        targetKey: group.targetKey,
        ruleId: rule.id,
        ruleName: rule.name,
        kind: rule.kind,
        aggregate: rule.kind === "number" && rule.aggregate === "sum" ? "sum" : "total",
        unit: rule.unit,
        latest: {
          valueNum: group.latest.valueNum,
          valueText: group.latest.valueText,
          raw: group.latest.raw,
          at: group.latest.at,
        },
        dayChange: change(group.dayReferenceValueNum),
        weekChange: change(group.weekReferenceValueNum),
        series: group.recent.map((point) => ({
          at: point.at,
          valueNum: point.valueNum,
          valueText: point.valueText,
        })),
      };
    });
  assert.equal(body.cards.length, expectedCards.length);
  assert.deepEqual(
    body.cards.map((card) => ({
      taskId: card.taskId,
      taskName: card.taskName,
      targetKey: card.targetKey,
      ruleId: card.ruleId,
      ruleName: card.ruleName,
      kind: card.kind,
      aggregate: card.aggregate,
      unit: card.unit,
      latest: card.latest,
      dayChange: card.dayChange,
      weekChange: card.weekChange,
      series: card.series,
    })),
    expectedCards,
  );
  const scoreCard = body.cards.find(
    (card) => card.taskId === task1.id && card.targetKey === "a_bot#" && card.ruleId === SCORE_RULE.id,
  );
  assert.ok(scoreCard);
  assert.equal(scoreCard.dayChange, 520);
  assert.equal(scoreCard.weekChange, 820);
  assert.equal(scoreCard.series.length, 14);
  assert.equal(scoreCard.series[scoreCard.series.length - 1].valueNum, 1020);
  // listTasks 1 次 + 批量指标 2 次（最近 14 点 + 24h/7d 参考点），与分组数量无关
  assert.ok(
    storage2.queries.length <= 3,
    `概览应只做少量批量查询，实际执行了 ${storage2.queries.length} 次 SQL：${storage2.queries
      .map((query) => query.replace(/\s+/g, " ").slice(0, 80))
      .join(" | ")}`,
  );
});


test("指标 API：metrics 与 metrics/overview 返回统计方式 aggregate（老数据/文本默认 total）", async () => {
  const storage = new CountingSqlStorage();
  const store = new Store(storage as never);
  const now = Date.now();
  const totalRule: ExtractRule = {
    id: "r_total",
    name: "剩余次数",
    kind: "number",
    pattern: "(\\d+)",
    unit: "次",
  };
  const sumRule: ExtractRule = {
    id: "r_sum",
    name: "积分",
    kind: "number",
    pattern: "(\\d+)",
    aggregate: "sum",
    unit: "分",
  };
  const textRule: ExtractRule = {
    id: "r_level",
    name: "等级",
    kind: "text",
    pattern: "(\\S+)",
    aggregate: "sum",
  };
  const task = store.createTask(
    normalizeTaskInput(makeTaskInput("口径任务", [totalRule, sumRule, textRule])),
    now,
    now - DAY,
  );
  for (const [rule, valueNum, valueText] of [
    [totalRule, 3, null],
    [totalRule, 1, null],
    [sumRule, 10, null],
    [sumRule, 20, null],
    [textRule, null, "Lv.1"],
  ] as const) {
    store.insertMetric({
      taskId: task.id,
      targetKey: "a_bot#",
      ruleId: rule.id,
      ruleName: rule.name,
      valueNum,
      valueText,
      raw: "",
      at: now - 1000 + store.listMetrics({ taskId: task.id }).length,
      logId: null,
    });
  }
  const ctx = {
    storage: {
      sql: storage,
      getAlarm: async () => null,
      setAlarm: async () => undefined,
      deleteAlarm: async () => undefined,
    },
  };
  const agent = new TgAgent(ctx as never, {} as never);

  const metricsRes = await agent.fetch(new Request(`http://do/metrics?taskId=${task.id}&days=30`));
  assert.equal(metricsRes.status, 200);
  const metricsBody = (await metricsRes.json()) as {
    groups: Array<{ ruleId: string; aggregate: "total" | "sum" }>;
  };
  const byRule = Object.fromEntries(metricsBody.groups.map((group) => [group.ruleId, group.aggregate]));
  assert.equal(byRule.r_total, "total");
  assert.equal(byRule.r_sum, "sum");
  assert.equal(byRule.r_level, "total", "文本规则默认 total");

  const overviewRes = await agent.fetch(new Request("http://do/metrics/overview"));
  assert.equal(overviewRes.status, 200);
  const overviewBody = (await overviewRes.json()) as {
    cards: Array<{
      ruleId: string;
      aggregate: "total" | "sum";
      latest: { valueNum: number | null };
      series: Array<{ valueNum: number | null }>;
    }>;
  };
  const cardByRule = Object.fromEntries(
    overviewBody.cards
      .filter((card) => card.ruleId.startsWith("r_"))
      .map((card) => [card.ruleId, card.aggregate]),
  );
  assert.equal(cardByRule.r_total, "total");
  assert.equal(cardByRule.r_sum, "sum");
  assert.equal(cardByRule.r_level, "total");
  const sumCard = overviewBody.cards.find((card) => card.ruleId === "r_sum");
  assert.ok(sumCard);
  assert.equal(sumCard.latest.valueNum, 30, "累计求和卡片主值展示累计总数");
  assert.deepEqual(
    sumCard.series.map((point) => point.valueNum),
    [10, 30],
    "累计求和卡片趋势线按累计口径",
  );
});

test("指标概览：累计求和规则较昨日/较上周按累计差值计算", async () => {
  const storage = new CountingSqlStorage();
  const store = new Store(storage as never);
  const now = 1_800_000_000_000;
  const sumRule: ExtractRule = {
    id: "r_sum",
    name: "签到奖励",
    kind: "number",
    pattern: "(\\d+)",
    aggregate: "sum",
  };
  const task = store.createTask(
    normalizeTaskInput(makeTaskInput("累计任务", [sumRule])),
    now,
    now - DAY,
  );
  const insert = (at: number, valueNum: number) =>
    store.insertMetric({
      taskId: task.id,
      targetKey: "a_bot#",
      ruleId: sumRule.id,
      ruleName: sumRule.name,
      valueNum,
      valueText: null,
      raw: String(valueNum),
      at,
      logId: null,
    });
  insert(now - 2 * DAY, 5);
  insert(now - DAY - 1000, 3);
  insert(now - 1000, 7);

  const ctx = {
    storage: {
      sql: storage,
      getAlarm: async () => null,
      setAlarm: async () => undefined,
      deleteAlarm: async () => undefined,
    },
  };
  const agent = new TgAgent(ctx as never, {} as never);
  const res = await agent.fetch(new Request("http://do/metrics/overview"));
  const body = (await res.json()) as {
    cards: Array<{
      ruleId: string;
      latest: { valueNum: number | null };
      dayChange: number | null;
      weekChange: number | null;
    }>;
  };
  const card = body.cards.find((item) => item.ruleId === sumRule.id);
  assert.ok(card);
  assert.equal(card.latest.valueNum, 15, "累计总数 = 5 + 3 + 7");
  assert.equal(card.dayChange, 7, "较昨日 = 24 小时内的新增 7");
  assert.equal(card.weekChange, null, "无 7 天前参考点时不给较上周");
});
