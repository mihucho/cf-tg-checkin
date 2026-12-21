import type { MetricGroup } from "../../app/types";
import { formatMetricValue } from "./format";

/** 任务详情指标图配色：优先复用现有设计令牌，固定色只作补充 */
export const TASK_METRIC_SERIES_COLORS = [
  "var(--accent)",
  "var(--warn)",
  "var(--tag-group)",
  "var(--tag-channel)",
  "var(--ok)",
  "var(--fail)",
  "#0891b2",
  "#c026d3",
];

export interface TaskMetricSeriesPoint {
  at: number;
  valueNum: number;
}

export interface TaskMetricSeries {
  key: string;
  ruleId: string;
  targetKey: string;
  name: string;
  unit: string;
  color: string;
  points: TaskMetricSeriesPoint[];
  latestValueNum: number;
  latestAt: number;
  /** 图例展示用：最新值（含单位） */
  latestLabel: string;
}

function seriesColor(index: number): string {
  return TASK_METRIC_SERIES_COLORS[index % TASK_METRIC_SERIES_COLORS.length];
}

/**
 * 把任务详情返回的 metricGroups 收敛成独立指标图系列：
 * - 只保留数值型且有有效 valueNum 点的组；
 * - 多目标时系列名附带 targetLabel，同规则不同目标也分开；
 * - 每个系列的数据点按 at 升序排列。
 */
export function buildTaskMetricSeries(groups: MetricGroup[], multiTarget: boolean): TaskMetricSeries[] {
  const result: TaskMetricSeries[] = [];
  groups.forEach((group, groupIndex) => {
    if (group.kind === "text") return;
    const rawPoints = Array.isArray(group.series) ? group.series : [];
    const points: TaskMetricSeriesPoint[] = [];
    for (const point of rawPoints) {
      const at = Number(point?.at);
      const valueNum = point?.valueNum === null || point?.valueNum === undefined ? NaN : Number(point.valueNum);
      if (!Number.isFinite(at) || !Number.isFinite(valueNum)) continue;
      points.push({ at, valueNum });
    }
    points.sort((a, b) => a.at - b.at);
    if (!points.length) return;
    const latest = points[points.length - 1];
    const ruleName = String(group.ruleName || "指标").trim();
    const targetPart = multiTarget
      ? String(group.targetLabel || group.targetKey || "").trim()
      : "";
    const name = [ruleName, targetPart].filter(Boolean).join(" · ");
    const unit = String(group.unit ?? "");
    result.push({
      key: `${group.targetKey || ""}\u0000${group.ruleId || ""}\u0000${groupIndex}`,
      ruleId: String(group.ruleId || ""),
      targetKey: String(group.targetKey || ""),
      name,
      unit,
      color: seriesColor(result.length),
      points,
      latestValueNum: latest.valueNum,
      latestAt: latest.at,
      latestLabel: formatMetricValue({ kind: "number", unit }, { valueNum: latest.valueNum, valueText: null }),
    });
  });
  return result;
}
