/** 回复数据提取：预设正则、数值解析、正则安全校验、提取、告警、分组与字段闭环 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import {
  EXTRACT_PRESETS,
  METRIC_RETENTION_MS,
  chooseMetricAlert,
  evaluateMetricAlert,
  extractRuleFromReplies,
  extractRulesHaveAuxiliary,
  findExtractPreset,
  formatMetricValue,
  groupMetricsByTarget,
  MAX_EXTRACT_INPUT,
  metricAlertThrottleKey,
  metricChangeAgainst,
  metricPruneDeadline,
  nextMetricMaintenanceAt,
  normalizeExtractRules,
  parseMetricNumber,
  pruneMetricsUntilDone,
  selectMetricAlert,
  validateExtractPattern,
  type ExtractPreset,
} from "../backend/metrics.ts";
import { normalizeTaskInput, taskFingerprint, taskToExport } from "../backend/task.ts";
import { isThrottleActive, isThrottledEvent, notifyThrottleKey, throttleWindowMs } from "../backend/notify/events.ts";
import type { ExtractRule, MetricPoint, Task, TaskInput } from "../backend/types.ts";

const DAY = 86_400_000;

function rule(patch: Partial<ExtractRule> = {}): ExtractRule {
  return {
    id: "r_1",
    name: "积分",
    kind: "number",
    pattern: "当前积分[：:]\\s*([\\d,]+)",
    ...patch,
  };
}

function taskInput(patch: Partial<TaskInput> = {}): TaskInput {
  return {
    name: "任务",
    enabled: true,
    target: { kind: "user", id: "example_bot", username: "example_bot" },
    threadId: null,
    schedule: { kind: "daily", time: "09:30" },
    steps: [{ type: "text", text: "签到" }],
    successKeywords: [],
    timeoutSeconds: 30,
    stepDelaySeconds: 3,
    deleteAfterSeconds: 0,
    cleanupPrevious: true,
    source: "ui",
    ...patch,
  } as TaskInput;
}

/* ---------- 预设 ---------- */

const PRESET_SAMPLES: Record<string, { sample: string; raw: string; value: number }> = {
  积分: { sample: "签到成功\n当前积分：1,234", raw: "1,234", value: 1234 },
  余额: { sample: "当前余额：1,234.50", raw: "1,234.50", value: 1234.5 },
  排名: { sample: "排名：3", raw: "3", value: 3 },
  连续天数: { sample: "连续签到 7 天", raw: "7", value: 7 },
  金币: { sample: "金币：520", raw: "520", value: 520 },
};

test("预设正则：全部可编译、通过安全校验并匹配示例", () => {
  const names = new Set<string>();
  for (const preset of EXTRACT_PRESETS as ExtractPreset[]) {
    assert.equal(names.has(preset.name), false, `预设名称重复：${preset.name}`);
    names.add(preset.name);
    assert.equal(validateExtractPattern(preset.pattern).ok, true, `${preset.name} 正则不合法`);
    const sample = PRESET_SAMPLES[preset.name];
    assert.ok(sample, `缺少 ${preset.name} 的测试样本`);
    const result = extractRuleFromReplies(
      { id: "r", name: preset.name, kind: preset.kind, pattern: preset.pattern },
      [{ text: sample.sample }],
    );
    assert.equal(result.ok, true, `${preset.name} 未匹配：${result.ok ? "" : result.reason}`);
    if (!result.ok) continue;
    assert.equal(result.value.raw, sample.raw);
    assert.equal(result.value.valueNum, sample.value);
    assert.equal(findExtractPreset(preset.name)?.pattern, preset.pattern);
  }
  assert.equal(findExtractPreset("不存在的预设"), null);
});

/* ---------- 数字解析 ---------- */

test("数字解析：千分位 / 小数 / 负数 / 非法值", () => {
  assert.equal(parseMetricNumber("1,234"), 1234);
  assert.equal(parseMetricNumber("1,234,567"), 1234567);
  assert.equal(parseMetricNumber("1,234.5"), 1234.5);
  assert.equal(parseMetricNumber("3.14"), 3.14);
  assert.equal(parseMetricNumber("-12,345.6"), -12345.6);
  assert.equal(parseMetricNumber("+8"), 8);
  assert.equal(parseMetricNumber(" 1 234 "), 1234);
  assert.equal(parseMetricNumber("abc"), null);
  assert.equal(parseMetricNumber(""), null);
  assert.equal(parseMetricNumber("1.2.3"), null);
  assert.equal(parseMetricNumber(null), null);
});

/* ---------- 正则安全校验 ---------- */

test("正则安全校验：长度 / 可编译 / 反向引用 / 嵌套量词 / 交替分组", () => {
  assert.equal(validateExtractPattern("当前积分[：:]\\s*([\\d,]+)").ok, true);
  assert.equal(validateExtractPattern("(?:当前)?余额[：:]\\s*(-?[\\d,]+)").ok, true);
  assert.equal(validateExtractPattern("(?:a|b)+").ok, false, "重复交替分组应拒绝");
  assert.equal(validateExtractPattern("(?:a|b)").ok, false, "无可捕获组 / 非捕获组不算捕获组");
  assert.equal(validateExtractPattern("x".repeat(201)).ok, false, "超长应拒绝");
  assert.equal(validateExtractPattern("").ok, false);
  assert.equal(validateExtractPattern("([a-z]+").ok, false, "无法编译应拒绝");
  assert.equal(validateExtractPattern("当前积分\\1(\\d+)").ok, false, "反向引用应拒绝");
  assert.equal(validateExtractPattern("(?<n>\\d+)\\k<n>").ok, false, "命名反向引用应拒绝");
  assert.equal(validateExtractPattern("(a+)+").ok, false, "嵌套量词应拒绝");
  assert.equal(validateExtractPattern("(a*)*").ok, false);
  assert.equal(validateExtractPattern("(?:\\d+){1,3}+").ok, false, "重复的受限量词 / 编译错误");
  assert.equal(validateExtractPattern("([0-9]+)*").ok, false);
  assert.equal(validateExtractPattern("行1\n行2(\\d+)").ok, false, "换行控制符应拒绝");
  // 字符类里的括号与量词不算分组
  assert.equal(validateExtractPattern("([()*+]+)").ok, true);
  // 非捕获组 / 命名组 / 环视 / 转义括号与捕获组计数
  assert.equal(validateExtractPattern("abc").ok, false, "没有捕获组应拒绝");
  assert.equal(validateExtractPattern("(?:abc)").ok, false, "非捕获组不算捕获组");
  assert.equal(validateExtractPattern("(?=abc)").ok, false, "环视不算捕获组");
  assert.equal(validateExtractPattern("(?<=a)b").ok, false, "后行环视不算捕获组");
  assert.equal(validateExtractPattern("\\(abc\\)").ok, false, "转义括号不算捕获组");
  assert.equal(validateExtractPattern("[(](abc)").ok, true, "字符类里的括号被忽略，后面的捕获组有效");
  assert.equal(validateExtractPattern("(?<n>\\d+)").ok, true, "命名组按 JS 计数为第 1 捕获组");
  assert.equal(validateExtractPattern("(?<n>\\d+)-([a-z]+)").ok, true);
});

/* ---------- 提取 ---------- */

test("提取：全部回复里从后往前找首个命中，捕获组 1 为值", () => {
  const replies = [
    { stepIndex: 0, text: "当前积分：100", at: 1000 },
    { stepIndex: 1, text: "当前积分：2,345", at: 2000 },
  ];
  const result = extractRuleFromReplies(rule(), replies);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.raw, "2,345");
  assert.equal(result.value.matchedText, "当前积分：2,345");
  assert.equal(result.value.valueNum, 2345);
  assert.equal(result.value.stepIndex, 1);
  assert.equal(result.value.at, 2000);
});

test("提取：负数与文本规则、失败原因、输入截断 4000", () => {
  const negative = extractRuleFromReplies(
    rule({ pattern: "余额[：:]\\s*(-?[\\d,]+(?:\\.\\d+)?)" }),
    [{ text: "余额：-1,000.5" }],
  );
  assert.equal(negative.ok && negative.value.valueNum, -1000.5);

  const textRule = rule({ name: "等级", kind: "text", pattern: "等级[：:]\\s*(\\S+)" });
  const text = extractRuleFromReplies(textRule, [{ text: "等级：VIP" }]);
  assert.equal(text.ok && text.value.valueText, "VIP");
  assert.equal(text.ok && text.value.valueNum, null);

  const missing = extractRuleFromReplies(rule(), [{ text: "签到成功" }]);
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.reason, /未匹配/);

  const noGroup = extractRuleFromReplies(rule({ pattern: "当前积分\\s*\\d+" }), [{ text: "当前积分 10" }]);
  assert.equal(noGroup.ok, false);
  assert.match(noGroup.ok ? "" : noGroup.reason, /捕获组/);

  const badNumber = extractRuleFromReplies(rule({ pattern: "积分[：:]\\s*(\\S+)" }), [{ text: "积分：abc" }]);
  assert.equal(badNumber.ok, false);
  assert.match(badNumber.ok ? "" : badNumber.reason, /不是有效数字/);

  const longText = `${"x".repeat(MAX_EXTRACT_INPUT)}当前积分：99`;
  const truncated = extractRuleFromReplies(rule(), [{ text: longText }]);
  assert.equal(truncated.ok, false, "超过 4000 字符的部分不参与匹配");
});

/* ---------- 规范化 / 导出 / 指纹 ---------- */

test("normalizeExtractRules：裁剪、数量上限、名称唯一、正则校验", () => {
  const normalized = normalizeExtractRules([
    {
      id: "",
      name: "  积分  ",
      kind: "number",
      pattern: "积分[：:]\\s*(\\d+)",
      unit: "  分分分分分分分分分分分  ",
      alert: { onChange: true, thresholdAbove: "10", thresholdBelow: null, deltaAtLeast: -5 },
    },
    { name: "等级", kind: "text", pattern: "等级[：:]\\s*(\\S+)", alert: { onChange: false, thresholdAbove: null, thresholdBelow: null } },
  ]);
  assert.ok(normalized && normalized.length === 2);
  assert.equal(normalized![0].name, "积分");
  assert.equal(normalized![0].id, "r_1");
  assert.equal(normalized![0].unit, "分分分分分分分分分分");
  assert.deepEqual(normalized![0].alert, {
    onChange: true,
    thresholdAbove: 10,
    thresholdBelow: null,
    deltaAtLeast: null,
  });
  assert.equal(normalized![1].alert, undefined, "空 alert 应省略");
  assert.equal(normalized![1].id, "r_2");

  const many = Array.from({ length: 12 }, (_, index) => ({
    name: `规则${index}`,
    kind: "number" as const,
    pattern: "(\\d+)",
  }));
  assert.equal(normalizeExtractRules(many)?.length, 8, "最多 8 条");
  assert.equal(normalizeExtractRules([]), undefined);
  assert.equal(normalizeExtractRules(undefined), undefined);

  assert.throws(
    () =>
      normalizeExtractRules([
        { name: "积分", kind: "number", pattern: "(\\d+)" },
        { name: "积分", kind: "number", pattern: "(\\d+)" },
      ]),
    /重复/,
  );
  assert.throws(() => normalizeExtractRules([{ name: "", kind: "number", pattern: "(\\d+)" }]), /名称/);
  assert.throws(() => normalizeExtractRules([{ name: "x", kind: "bad", pattern: "(\\d+)" }]), /类型/);
  assert.throws(() => normalizeExtractRules([{ name: "x", kind: "number", pattern: "(a+)+" }]), /嵌套量词/);
  assert.throws(() => normalizeExtractRules([{ name: "x", kind: "number", pattern: "(" }]), /无法编译/);
});

test("字段闭环：extractRules 走 normalizeTaskInput / taskToExport，但不参与 taskFingerprint", () => {
  const rules: ExtractRule[] = [
    {
      id: "r_score",
      name: "积分",
      kind: "number",
      pattern: "当前积分[：:]\\s*([\\d,]+)",
      unit: "分",
      alert: { onChange: true, thresholdAbove: 1000, thresholdBelow: null, deltaAtLeast: 100 },
    },
  ];
  const normalized = normalizeTaskInput(taskInput({ extractRules: rules }));
  assert.deepEqual(normalized.extractRules, rules);

  const task = { ...normalized, id: 7 } as Task;
  const exported = taskToExport(task);
  assert.deepEqual(exported.extractRules, rules, "导出保留 unit / alert 等附属配置");

  const base = taskInput({ extractRules: rules });
  const changedPattern = taskInput({
    extractRules: [{ ...rules[0], pattern: "积分[：:]\\s*(\\d+)" }],
  });
  const auxiliaryOnly = taskInput({
    extractRules: [{ ...rules[0], unit: "点", alert: { onChange: false, thresholdAbove: null, thresholdBelow: null, deltaAtLeast: null } }],
  });
  assert.equal(taskFingerprint(base), taskFingerprint(changedPattern), "提取规则不同仍视为同一任务，避免重复执行");
  assert.equal(taskFingerprint(base), taskFingerprint(auxiliaryOnly), "提取规则不参与指纹");
  assert.equal(extractRulesHaveAuxiliary(rules), true);
  assert.equal(extractRulesHaveAuxiliary([rule()]), false);
  assert.equal(extractRulesHaveAuxiliary(undefined), false);
});

/* ---------- 告警 ---------- */

test("告警：阈值、变化幅度、文本变化", () => {
  const numberRule = rule({
    alert: { onChange: true, thresholdAbove: 1000, thresholdBelow: 0, deltaAtLeast: 100 },
  });
  const small = evaluateMetricAlert(numberRule, { valueNum: 100, valueText: null }, { valueNum: 150, valueText: null });
  assert.equal(small.changed, false, "低于最小变化幅度不告警");
  assert.equal(small.delta, 50);
  assert.equal(small.threshold, null);

  const big = evaluateMetricAlert(numberRule, { valueNum: 100, valueText: null }, { valueNum: 250, valueText: null });
  assert.equal(big.changed, true);
  assert.equal(big.delta, 150);

  const first = evaluateMetricAlert(numberRule, null, { valueNum: 1200, valueText: null });
  assert.equal(first.changed, false, "首次没有上一次值可比");
  assert.equal(first.threshold, "above");

  const below = evaluateMetricAlert(numberRule, { valueNum: 10, valueText: null }, { valueNum: -5, valueText: null });
  assert.equal(below.threshold, "below");

  const equal = evaluateMetricAlert(
    rule({ alert: { onChange: false, thresholdAbove: 100, thresholdBelow: null, deltaAtLeast: null } }),
    { valueNum: 50, valueText: null },
    { valueNum: 100, valueText: null },
  );
  assert.equal(equal.threshold, null, "等于阈值不告警");

  const textRule = rule({
    name: "等级",
    kind: "text",
    pattern: "等级[：:]\\s*(\\S+)",
    alert: { onChange: true, thresholdAbove: null, thresholdBelow: null, deltaAtLeast: null },
  });
  const changed = evaluateMetricAlert(textRule, { valueNum: null, valueText: "A" }, { valueNum: null, valueText: "B" });
  assert.equal(changed.changed, true);
  assert.equal(changed.threshold, null);
  const same = evaluateMetricAlert(textRule, { valueNum: null, valueText: "A" }, { valueNum: null, valueText: "A" });
  assert.equal(same.changed, false);
});

test("告警防抖：同一规则 1 小时窗口，主体键互不压制", () => {
  assert.equal(isThrottledEvent("metric_changed"), true);
  assert.equal(isThrottledEvent("metric_threshold"), true);
  assert.equal(throttleWindowMs("metric_changed"), 3600_000);
  assert.equal(throttleWindowMs("metric_threshold"), 3600_000);
  const keyA = notifyThrottleKey("metric_changed", "task:1:rule:a");
  const keyB = notifyThrottleKey("metric_changed", "task:1:rule:b");
  assert.notEqual(keyA, keyB);
  assert.equal(keyA, "notify:metric_changed:task:1:rule:a:at");
  const now = 10_000_000;
  assert.equal(isThrottleActive(now - 30 * 60_000, now, "metric_changed"), true);
  assert.equal(isThrottleActive(now - 61 * 60_000, now, "metric_changed"), false);
  assert.equal(isThrottleActive(0, now, "metric_changed"), false);
});

/* ---------- 分组与展示 ---------- */

test("多目标按 target_key 分组：各自计算较昨日变化不串值", () => {
  const t0 = 1_700_000_000_000;
  const points: MetricPoint[] = [
    { id: 1, taskId: 5, targetKey: "a_bot#", ruleId: "r1", ruleName: "积分", valueNum: 10, valueText: null, raw: "10", at: t0, logId: null },
    { id: 2, taskId: 5, targetKey: "b_bot#", ruleId: "r1", ruleName: "积分", valueNum: 100, valueText: null, raw: "100", at: t0 + 1000, logId: null },
    { id: 3, taskId: 5, targetKey: "a_bot#", ruleId: "r1", ruleName: "积分", valueNum: 25, valueText: null, raw: "25", at: t0 + DAY, logId: null },
    { id: 4, taskId: 5, targetKey: "b_bot#", ruleId: "r1", ruleName: "积分", valueNum: 80, valueText: null, raw: "80", at: t0 + DAY + 1000, logId: null },
  ];
  const groups = groupMetricsByTarget(points);
  assert.equal(groups.length, 2);
  const groupA = groups.find((item) => item.targetKey === "a_bot#")!;
  const groupB = groups.find((item) => item.targetKey === "b_bot#")!;
  assert.equal(groupA.latest.valueNum, 25);
  assert.equal(groupA.dayChange, 15);
  assert.equal(groupB.latest.valueNum, 80);
  assert.equal(groupB.dayChange, -20);
  assert.equal(groupA.series.length, 2);
  // 较上周没有足够历史点时为 null
  assert.equal(groupA.weekChange, null);
  assert.equal(metricChangeAgainst([{ at: t0, valueNum: 1 }], t0, DAY), null);
});

test("指标展示文本：单位 / 数字 / 文本", () => {
  assert.equal(formatMetricValue({ kind: "number", unit: "分" }, { valueNum: 1234.5, valueText: null }), "1234.5 分");
  assert.equal(formatMetricValue({ kind: "text", unit: "级" }, { valueNum: null, valueText: "VIP" }), "VIP 级");
  assert.equal(formatMetricValue({ kind: "number" }, { valueNum: null, valueText: null }), "—");
});


test("正则安全校验：已知绕过结构被拒绝，常见安全结构放行", () => {
  const blocked = [
    "(a+){1,20}$",
    "((a|aa))+$",
    "(?:a|aa){1,20}(\\d+)",
    "(a+){2}",
    "a*a*a*a*b(\\d+)",
    ".*.*x(\\d+)",
    "\\d+\\d+(\\d+)",
    "[a-z]+[a-z0-9]+(\\d+)",
    "(a+)?+",
    // 零宽结构 / 空分组 / 环视不得切断相邻重叠的无限量词（都带捕获组，避免被捕获组校验掩盖）
    "^(x)?a*(?:){16}a*b$",
    "^a*(?:){16}a*b(\\d+)$",
    "^a*(?:)*a*b(\\d+)$",
    "a*(?:)a*b(\\d+)",
    "a*(?=a)a*b(\\d+)",
    "a*\\ba*b(\\d+)",
    "a*\\b\\ba*b(\\d+)",
    "a*^a*b(\\d+)",
    "a*(?:(?:))a*b(\\d+)",
    "a*(?:x|)a*b(\\d+)",
  ];
  for (const pattern of blocked) {
    const result = validateExtractPattern(pattern);
    assert.equal(result.ok, false, `应拒绝：${pattern}`);
  }
  const allowed = [
    "(?:当前)?余额[：:]\\s*(-?[\\d,]+(?:\\.\\d+)?)",
    "(\\d+)\\s*",
    "(\\w+)\\s+(\\d+)",
    "(?:a|b)(\\d+)",
    "([a-z]+)([0-9]+)",
    "(\\d+)",
    "([a-z]+:)(\\d+)",
    // 必选消费字符的分隔（非零宽）仍可切断相邻无限量词
    "a*[()]a*b(\\d+)",
    "a*(?:x|y)a*b(\\d+)",
  ];
  for (const pattern of allowed) {
    const result = validateExtractPattern(pattern);
    assert.equal(result.ok, true, `应放行：${pattern}（${result.ok ? "" : result.error}）`);
  }
});

test("告警配置校验：thresholdBelow 必须小于 thresholdAbove", () => {
  assert.throws(
    () =>
      normalizeExtractRules([
        {
          name: "积分",
          kind: "number",
          pattern: "(\\d+)",
          alert: { onChange: false, thresholdAbove: 100, thresholdBelow: 100, deltaAtLeast: null },
        },
      ]),
    /thresholdBelow.*thresholdAbove/,
  );
  assert.throws(
    () =>
      normalizeExtractRules([
        {
          name: "积分",
          kind: "number",
          pattern: "(\\d+)",
          alert: { onChange: false, thresholdAbove: 100, thresholdBelow: 120, deltaAtLeast: null },
        },
      ]),
    /thresholdBelow.*thresholdAbove/,
  );
  const ok = normalizeExtractRules([
    {
      name: "积分",
      kind: "number",
      pattern: "(\\d+)",
      alert: { onChange: true, thresholdAbove: 100, thresholdBelow: 10, deltaAtLeast: 5 },
    },
  ]);
  assert.equal(ok?.[0].alert?.thresholdBelow, 10);
});

test("指标清理：201+ 行积压在预算内循环删完，预算耗尽时保留剩余", () => {
  class FakeMetricStore {
    rows: number[] = [];
    calls: number[] = [];
    pruneMetrics(before: number, limit: number): number {
      this.calls.push(limit);
      const kept: number[] = [];
      let removed = 0;
      for (const at of this.rows) {
        if (at < before && removed < limit) removed += 1;
        else kept.push(at);
      }
      this.rows = kept;
      return removed;
    }
  }

  const now = 1_800_000_000_000;
  const expired = now - METRIC_RETENTION_MS - 1_000;
  const fresh = now - 1_000;
  const store = new FakeMetricStore();
  // 450 条过期 + 5 条保留
  store.rows = [
    ...Array.from({ length: 450 }, () => expired),
    ...Array.from({ length: 5 }, () => fresh),
  ];
  const removed = pruneMetricsUntilDone(store, now, now + 10_000, { nowFn: () => now });
  assert.equal(removed, 450, "应分批删完 450 行过期数据");
  assert.equal(store.calls.length, 3, "200 + 200 + 50 共 3 批");
  assert.deepEqual(store.calls, [200, 200, 200]);
  assert.equal(store.rows.length, 5, "未过期数据保留");

  // 预算只剩一次调用：只删一批，剩余留给下一轮
  const store2 = new FakeMetricStore();
  store2.rows = Array.from({ length: 450 }, () => expired);
  let clock = now;
  const removed2 = pruneMetricsUntilDone(store2, now, now + 1, {
    nowFn: () => {
      const value = clock;
      clock += 1;
      return value;
    },
  });
  assert.equal(removed2, 200, "预算耗尽时只删单批");
  assert.equal(store2.rows.length, 250);

  assert.equal(nextMetricMaintenanceAt(expired), expired + METRIC_RETENTION_MS);
  assert.equal(nextMetricMaintenanceAt(null), null);
});

test("告警共享节流：阈值优先于变化，变化/阈值共用同一规则桶", () => {
  const both = evaluateMetricAlert(
    rule({ alert: { onChange: true, thresholdAbove: 100, thresholdBelow: 0, deltaAtLeast: null } }),
    { valueNum: 50, valueText: null },
    { valueNum: 200, valueText: null },
  );
  assert.equal(both.changed, true);
  assert.equal(both.threshold, "above");
  assert.equal(chooseMetricAlert(both), "threshold", "单次判定优先阈值告警");
  assert.equal(
    chooseMetricAlert({ changed: true, delta: 10, threshold: null }),
    "changed",
  );
  assert.equal(chooseMetricAlert({ changed: false, delta: 0, threshold: null }), null);

  // 同一规则共用一个键，不再按事件类型拆分
  const key = metricAlertThrottleKey(1, "r_score");
  assert.equal(key, "notify:metric_alert:task:1:rule:r_score:at");
  assert.notEqual(key, metricAlertThrottleKey(1, "r_other"));
  assert.notEqual(key, metricAlertThrottleKey(2, "r_score"));
});


test("告警订阅组合：阈值未订阅时回退已订阅的变化告警", () => {
  const both: { changed: boolean; delta: number | null; threshold: "above" } = {
    changed: true,
    delta: 100,
    threshold: "above",
  };
  assert.equal(selectMetricAlert(both, { changed: true, threshold: true }), "threshold");
  assert.equal(selectMetricAlert(both, { changed: true, threshold: false }), "changed");
  assert.equal(selectMetricAlert(both, { changed: false, threshold: true }), "threshold");
  assert.equal(selectMetricAlert(both, { changed: false, threshold: false }), null);
  const onlyChanged = { changed: true, delta: 10, threshold: null };
  assert.equal(selectMetricAlert(onlyChanged, { changed: false, threshold: true }), null);
  assert.equal(selectMetricAlert(onlyChanged, { changed: true, threshold: false }), "changed");
  const onlyThreshold = { changed: false, delta: null, threshold: "below" as const };
  assert.equal(selectMetricAlert(onlyThreshold, { changed: true, threshold: false }), null);
  assert.equal(selectMetricAlert(onlyThreshold, { changed: true, threshold: true }), "threshold");
});

test("指标清理：有其它待办工作时使用扣除预留时间的截止点", () => {
  const tickDeadline = 10_000;
  assert.equal(metricPruneDeadline(tickDeadline, false, 8_000), tickDeadline);
  assert.equal(metricPruneDeadline(tickDeadline, true, 8_000), 2_000);

  // 模拟每批耗时 100ms 的积压：清理在预留线（now+600）前停止，其余工作仍有 400ms 可用
  const now = 1_700_000_000_000;
  const tickDeadlineNow = now + 1_000;
  const deadline = metricPruneDeadline(tickDeadlineNow, true, 400);
  let clock = now;
  const slowStore = {
    pruneMetrics() {
      clock += 100;
      return 200; // 始终有积压
    },
  };
  const removed = pruneMetricsUntilDone(slowStore, now, deadline, {
    nowFn: () => clock,
    batchSize: 200,
  });
  assert.equal(removed, 1_200, "应连续清理到预留线前");
  assert.ok(
    tickDeadlineNow - clock >= 400,
    `应保留至少 400ms 给其它工作，剩余 ${tickDeadlineNow - clock}`,
  );
});

test("复现：零宽结构隔开的相邻 a* 被拒绝", () => {
  const exploit = "^(x)?a*(?:){16}a*b$";
  const result = validateExtractPattern(exploit);
  assert.equal(result.ok, false, "应拒绝零宽空分组隔开的相邻无限量词");
  assert.match(result.ok ? "" : result.error, /零宽|相邻/);
});


test("正则安全校验：可空分组内部的无限量词传播到父序列", () => {
  // 复现：长度 103 = ^(x)? + 16 个 (?:a*) + b$
  const exploit = `^(x)?${"(?:a*)".repeat(16)}b$`;
  assert.equal(exploit.length, 103);
  const exploitResult = validateExtractPattern(exploit);
  assert.equal(exploitResult.ok, false, "应拒绝 16 个可空 a* 分组连续拼接");

  const blocked = [
    "a*(?:a*)(\\d+)",
    "a*(a*)(\\d+)",
    "a*(?:(?:a*))(\\d+)",
    "a*(?:a*|b)(\\d+)",
    "a*(?:b|a*)(\\d+)",
    "a*(?:a*)?(\\d+)",
    "a*(?:a+)(\\d+)",
    "(?:a*)(?:a*)(\\d+)",
    "^(x)?(?:a*){16}b$",
    "^(x)?(?:(?:a*)){16}b$",
    // 分组自身被无限量词修饰（组内无量词）
    "^(x)?(?:a)*(?:a)*b$",
    "(?:a)*(?:a)*(\\d+)",
    "(?:a)+(?:a)+(\\d+)",
    "(?:a)*(?:(?:a))*(\\d+)",
    "(?:(?:a))+(?:(?:a))+(\\d+)",
    "^(x)?(?:a)+(?:a)+b$",
  ];
  // 103 字符复现：^(x)? + 16 个 (?:a)* + b$
  const groupExploit = `^(x)?${"(?:a)*".repeat(16)}b$`;
  assert.equal(groupExploit.length, 103);
  blocked.push(groupExploit);
  for (const pattern of blocked) {
    assert.equal(validateExtractPattern(pattern).ok, false, `应拒绝：${pattern}`);
  }

  // 合法常见规则不受影响
  const allowed = [
    "等级[：:]\\s*(\\S+)",
    "(\\w+)\\s+(\\d+)",
    "([a-z]+:)(\\d+)",
    "(?:a*)(?:b*)(\\d+)",
    "^(x)?a*(?:){16}b$",
    "^(x)?a*(?:){16}b(\\d+)$",
    "(x)(?:a)*",
    "(x)(?:a)+",
    "(?:a)*(?:b)*(\\d+)",
  ];
  for (const pattern of allowed) {
    const result = validateExtractPattern(pattern);
    assert.equal(result.ok, true, `应放行：${pattern}（${result.ok ? "" : result.error}）`);
  }
});


test("normalizeExtractRules：aggregate 仅数字规则保留 sum，非法值/文本规则按默认 total", () => {
  const sum = normalizeExtractRules([
    { name: "加数", kind: "number", pattern: "(\\d+)", aggregate: "sum" },
  ]);
  assert.equal(sum?.[0].aggregate, "sum");

  const explicitTotal = normalizeExtractRules([
    { name: "总数", kind: "number", pattern: "(\\d+)", aggregate: "total" },
  ]);
  assert.equal(explicitTotal?.[0].aggregate, undefined, "total 为默认值，不落字段");

  const invalid = normalizeExtractRules([
    { name: "非法", kind: "number", pattern: "(\\d+)", aggregate: "avg" },
  ]);
  assert.equal(invalid?.[0].aggregate, undefined, "非法值按默认 total");

  const textRule = normalizeExtractRules([
    { name: "文本", kind: "text", pattern: "(\\S+)", aggregate: "sum" },
  ]);
  assert.equal(textRule?.[0].aggregate, undefined, "文本规则忽略 aggregate");

  const legacy = normalizeExtractRules([{ name: "老数据", kind: "number", pattern: "(\\d+)" }]);
  assert.equal(legacy?.[0].aggregate, undefined, "老数据无 aggregate 等同 total");

  assert.equal(extractRulesHaveAuxiliary([rule({ aggregate: "sum" })]), true);
  assert.equal(extractRulesHaveAuxiliary([rule()]), false);
});

test("字段闭环：aggregate 随规则导入导出保留，不参与指纹", () => {
  const rules: ExtractRule[] = [rule({ aggregate: "sum", unit: "分" })];
  const normalized = normalizeTaskInput(taskInput({ extractRules: rules }));
  assert.equal(normalized.extractRules?.[0].aggregate, "sum");
  const task = { ...normalized, id: 7 } as Task;
  const exported = taskToExport(task);
  assert.equal(exported.extractRules?.[0].aggregate, "sum");
  const other = taskInput({ extractRules: [rule({ aggregate: "sum", unit: "分", pattern: "积分[：:]\\s*(\\d+)" })] });
  assert.equal(taskFingerprint(taskInput({ extractRules: rules })), taskFingerprint(other));
});


test("normalizeExtractRules：thresholdBasis 仅累计求和数字规则保留 day，其余默认 single", () => {
  const day = normalizeExtractRules([
    { name: "积分", kind: "number", pattern: "(\\d+)", aggregate: "sum", thresholdBasis: "day" },
  ]);
  assert.equal(day?.[0].thresholdBasis, "day");
  assert.equal(extractRulesHaveAuxiliary(day), true);

  const total = normalizeExtractRules([
    { name: "剩余", kind: "number", pattern: "(\\d+)", thresholdBasis: "day" },
  ]);
  assert.equal(total?.[0].thresholdBasis, undefined, "取最新值规则不允许当日累计");

  const explicitSingle = normalizeExtractRules([
    { name: "积分", kind: "number", pattern: "(\\d+)", aggregate: "sum", thresholdBasis: "single" },
  ]);
  assert.equal(explicitSingle?.[0].thresholdBasis, undefined, "single 为默认值省略");

  const invalid = normalizeExtractRules([
    { name: "积分", kind: "number", pattern: "(\\d+)", aggregate: "sum", thresholdBasis: "week" },
  ]);
  assert.equal(invalid?.[0].thresholdBasis, undefined, "非法值按默认 single");

  const textRule = normalizeExtractRules([
    { name: "等级", kind: "text", pattern: "(\\S+)", aggregate: "sum", thresholdBasis: "day" },
  ]);
  assert.equal(textRule?.[0].thresholdBasis, undefined, "文本规则忽略 thresholdBasis");

  const legacy = normalizeExtractRules([
    { name: "老数据", kind: "number", pattern: "(\\d+)", aggregate: "sum" },
  ]);
  assert.equal(legacy?.[0].thresholdBasis, undefined, "老数据默认 single");
});

test("evaluateMetricAlert：阈值可按传入的当日累计值判定，变化仍按单次值", () => {
  const dayRule = rule({
    aggregate: "sum",
    thresholdBasis: "day",
    alert: { onChange: true, thresholdAbove: 100, thresholdBelow: null, deltaAtLeast: 0 },
  });
  const single = evaluateMetricAlert(dayRule, { valueNum: 40, valueText: null }, { valueNum: 50, valueText: null });
  assert.equal(single.threshold, null, "单次 50 未超过 100");
  assert.equal(single.changed, true, "变化告警仍按单次值 50 - 40 判定");

  const day = evaluateMetricAlert(
    dayRule,
    { valueNum: 40, valueText: null },
    { valueNum: 50, valueText: null },
    { thresholdValue: 110 },
  );
  assert.equal(day.threshold, "above", "当日累计 110 超过 100");
  assert.equal(day.delta, 10, "变化幅度仍为单次差值");
  assert.equal(day.changed, true);
});
