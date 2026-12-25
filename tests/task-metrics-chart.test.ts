/** 任务详情指标图：系列构建、统一 Tabs 切换与横向滚动容器回归 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "./harness.ts";
import {
  applyMetricSeriesMode,
  buildTaskMetricSeries,
  cumulativeMetricPoints,
  metricAggregateLabel,
  metricSeriesModeLabel,
} from "../frontend/src/features/metrics/taskSeries.ts";
import type { MetricGroup } from "../frontend/src/app/types.ts";

function group(over: Partial<MetricGroup>): MetricGroup {
  return {
    taskId: 18,
    targetKey: "a_bot#",
    targetLabel: "@a_bot",
    ruleId: "r_score",
    ruleName: "积分",
    kind: "number",
    unit: "分",
    series: [],
    latest: null,
    ...over,
  };
}

test("任务详情指标图：同规则多目标拆成独立系列、文本指标不入图、点按时间升序", () => {
  const groups: MetricGroup[] = [
    group({
      targetKey: "a_bot#",
      targetLabel: "@a_bot",
      series: [
        { at: 300, valueNum: 30, valueText: null },
        { at: 100, valueNum: 10, valueText: null },
        { at: 200, valueNum: 20, valueText: null },
      ],
    }),
    group({
      targetKey: "b_bot#",
      targetLabel: "@b_bot",
      ruleId: "r_score",
      ruleName: "积分",
      series: [{ at: 100, valueNum: 5, valueText: null }],
    }),
    group({
      targetKey: "a_bot#",
      ruleId: "r_days",
      ruleName: "连续签到",
      unit: "天",
      series: [
        { at: 100, valueNum: 1, valueText: null },
        { at: 300, valueNum: 3, valueText: null },
      ],
    }),
    group({
      targetKey: "a_bot#",
      ruleId: "r_level",
      ruleName: "等级",
      kind: "text",
      unit: "",
      series: [
        { at: 100, valueNum: null, valueText: "青铜" },
        { at: 200, valueNum: null, valueText: "白银" },
      ],
    }),
  ];
  const series = buildTaskMetricSeries(groups, true);
  assert.equal(series.length, 3);
  assert.deepEqual(
    series.map((item) => item.name),
    ["积分 · @a_bot", "积分 · @b_bot", "连续签到 · @a_bot"],
  );
  assert.deepEqual(
    series[0].points,
    [
      { at: 100, valueNum: 10 },
      { at: 200, valueNum: 20 },
      { at: 300, valueNum: 30 },
    ],
  );
  assert.equal(series[0].latestLabel, "30 分");
  assert.equal(series[2].latestLabel, "3 天");
  assert.notEqual(series[0].color, series[1].color);
  assert.notEqual(series[1].color, series[2].color);

  const singleTarget = buildTaskMetricSeries(groups.slice(0, 1), false);
  assert.equal(singleTarget[0].name, "积分");
});

test("任务详情指标图：纯文本指标不显示图表，详情用统一 SlidingTabs 切换单个图表", () => {
  const textOnly = buildTaskMetricSeries(
    [
      group({
        kind: "text",
        ruleId: "r_level",
        ruleName: "等级",
        series: [{ at: 1, valueNum: null, valueText: "青铜" }],
      }),
    ],
    false,
  );
  assert.equal(textOnly.length, 0);

  const detail = fs.readFileSync("frontend/src/features/tasks/TaskDetailDialog.tsx", "utf8");
  const chart = fs.readFileSync("frontend/src/features/metrics/TaskMetricsChart.tsx", "utf8");
  const styles = fs.readFileSync("frontend/src/styles.css", "utf8");
  assert.match(detail, /SlidingTabs/);
  assert.match(detail, /className="task-metric-tabs"/);
  assert.match(detail, /className="task-metric-panel"/);
  assert.match(detail, /task-metric-tab-value/);
  assert.match(detail, /task-text-metrics/);
  assert.match(detail, /TaskMetricsChart series=\{activeSeries\}/);
  assert.match(detail, /useState<TaskMetricSeriesMode>\("cumulative"\)/, "累计求和默认展示累计值");
  assert.match(chart, /series: TaskMetricSeries/);
  assert.match(chart, /metric-chart-scroll/);
  assert.match(chart, /metric-chart-tooltip/);
  assert.match(chart, /onPointerMove/);
  assert.doesNotMatch(chart, /metric-chart-legend/, "图表内部不再重复渲染图例行");
  assert.match(styles, /\.task-metric-panel/);
  assert.match(styles, /\.task-metric-tab-value/);
  assert.match(styles, /\.task-text-metrics/);
  assert.match(styles, /\.metric-tab-dot/);
  assert.match(styles, /\.metric-chart-tooltip-bg/);
});


test("任务详情指标图：累计求和规则口径切换（单次值 / 累计值）与标签", () => {
  const sumSeries = buildTaskMetricSeries(
    [
      group({
        aggregate: "sum",
        series: [
          { at: 100, valueNum: 10, valueText: null },
          { at: 200, valueNum: 20, valueText: null },
          { at: 300, valueNum: 15, valueText: null },
        ],
      }),
    ],
    false,
  )[0];
  assert.equal(sumSeries.aggregate, "sum");
  assert.deepEqual(
    cumulativeMetricPoints(sumSeries.points),
    [
      { at: 100, valueNum: 10 },
      { at: 200, valueNum: 30 },
      { at: 300, valueNum: 45 },
    ],
  );
  assert.equal(applyMetricSeriesMode(sumSeries, "raw").latestLabel, "15 分");
  const cumulative = applyMetricSeriesMode(sumSeries, "cumulative");
  assert.deepEqual(
    cumulative.points,
    [
      { at: 100, valueNum: 10 },
      { at: 200, valueNum: 30 },
      { at: 300, valueNum: 45 },
    ],
  );
  assert.equal(cumulative.latestLabel, "45 分");
  assert.equal(sumSeries.latestLabel, "15 分", "单次值系列不被修改");

  const totalSeries = buildTaskMetricSeries(
    [
      group({
        series: [
          { at: 100, valueNum: 10, valueText: null },
          { at: 200, valueNum: 20, valueText: null },
        ],
      }),
    ],
    false,
  )[0];
  assert.equal(totalSeries.aggregate, "total");
  assert.deepEqual(
    applyMetricSeriesMode(totalSeries, "cumulative").points,
    totalSeries.points,
    "取最新值规则不提供累计口径",
  );

  assert.equal(metricAggregateLabel("sum"), "累计求和");
  assert.equal(metricAggregateLabel("total"), "取最新值");
  assert.equal(metricAggregateLabel(undefined), "取最新值");
  assert.equal(metricSeriesModeLabel("raw"), "单次值");
  assert.equal(metricSeriesModeLabel("cumulative"), "累计值");
});
