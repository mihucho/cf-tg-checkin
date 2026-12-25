import { createElement, useEffect, useState } from "react";
import { api } from "@/app/api";
import { closeModal, openModal } from "@/app/feedback";
import { formatDateTime, timezoneOffset } from "@/app/format";
import { useAppState } from "@/app/store";
import type { MetricGroup, MetricOverviewCard, MetricsResponse } from "@/app/types";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { EmptyState } from "@/components/PagePrimitives";
import { formatMetricChange, formatMetricNumber, formatMetricValue } from "./format";
import {
  cumulativeMetricPoints,
  metricSeriesModeLabel,
  type TaskMetricSeriesMode,
} from "./taskSeries";

const RANGE_OPTIONS = [
  { value: "30", label: "30 天" },
  { value: "90", label: "90 天" },
];

function LineChart({
  points,
  unit,
  timezone,
}: {
  points: Array<{ at: number; valueNum: number }>;
  unit?: string | null;
  timezone: number;
}) {
  if (!points.length) {
    return <EmptyState inline iconName="info" title="这段时间还没有数据点" />;
  }
  const width = 640;
  const height = 220;
  const padLeft = 52;
  const padRight = 16;
  const padTop = 16;
  const padBottom = 32;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const values = points.map((point) => point.valueNum);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || Math.max(Math.abs(max), 1);
  const minAt = points[0].at;
  const maxAt = points[points.length - 1].at;
  const timeSpan = maxAt - minAt || 1;
  const xOf = (at: number) =>
    points.length > 1 ? padLeft + ((at - minAt) / timeSpan) * plotW : padLeft + plotW / 2;
  const yOf = (value: number) => padTop + (1 - (value - min) / span) * plotH;
  const coords = points.map((point) => ({ x: xOf(point.at), y: yOf(point.valueNum) }));
  const polyline = coords.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" ");
  const area = `${coords[0].x.toFixed(1)},${(padTop + plotH).toFixed(1)} ${polyline} ${coords[coords.length - 1].x.toFixed(1)},${(padTop + plotH).toFixed(1)}`;
  const mid = (min + max) / 2;
  const yTicks = [max, mid, min];
  const unitText = unit ? ` ${unit}` : "";

  return (
    <div className="metric-chart-scroll">
      <svg
        className="metric-chart-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`指标趋势图：${points.length} 个数据点，最低 ${formatMetricNumber(min)}，最高 ${formatMetricNumber(max)}`}
      >
      {yTicks.map((tick, index) => {
        const y = yOf(tick);
        return (
          <g key={index}>
            <line
              x1={padLeft}
              y1={y}
              x2={width - padRight}
              y2={y}
              className="metric-chart-grid"
              vectorEffect="non-scaling-stroke"
            />
            <text x={padLeft - 8} y={y + 4} textAnchor="end" className="metric-chart-axis">
              {`${formatMetricNumber(tick)}${unitText}`}
            </text>
          </g>
        );
      })}
      <line
        x1={padLeft}
        y1={padTop + plotH}
        x2={width - padRight}
        y2={padTop + plotH}
        className="metric-chart-axis-line"
        vectorEffect="non-scaling-stroke"
      />
      {points.length > 1 ? <polygon points={area} className="metric-chart-area" /> : null}
      {points.length > 1 ? (
        <polyline points={polyline} className="metric-chart-line" fill="none" vectorEffect="non-scaling-stroke" />
      ) : null}
      {coords.length <= 60
        ? coords.map((point, index) => (
            <circle key={index} cx={point.x.toFixed(1)} cy={point.y.toFixed(1)} r="2.4" className="metric-chart-dot" />
          ))
        : null}
      <circle
        cx={coords[coords.length - 1].x.toFixed(1)}
        cy={coords[coords.length - 1].y.toFixed(1)}
        r="4"
        className="metric-chart-dot is-latest"
      />
      <text x={padLeft} y={height - 10} textAnchor="start" className="metric-chart-axis">
        {formatDateTime(minAt, timezone)}
      </text>
      <text x={width - padRight} y={height - 10} textAnchor="end" className="metric-chart-axis">
        {formatDateTime(maxAt, timezone)}
      </text>
    </svg>
    </div>
  );
}

function MetricChartView({ card }: { card: MetricOverviewCard }) {
  const timezone = useAppState((state) => timezoneOffset(state.data?.settings));
  const [days, setDays] = useState("30");
  const [groups, setGroups] = useState<MetricGroup[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [mode, setMode] = useState<TaskMetricSeriesMode>("cumulative");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    const params = new URLSearchParams();
    params.set("taskId", String(card.taskId));
    if (card.targetKey) params.set("targetKey", card.targetKey);
    params.set("ruleId", card.ruleId);
    params.set("days", days);
    (async () => {
      try {
        const res = await api<MetricsResponse>(`/api/metrics?${params.toString()}`);
        if (cancelled) return;
        setGroups(Array.isArray(res.groups) ? res.groups : []);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        setError((err as Error).message || "读取指标失败");
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [card.taskId, card.targetKey, card.ruleId, days]);

  const group = groups?.[0] ?? null;
  const aggregate = group?.aggregate ?? card.aggregate ?? "total";
  const rawPoints = (group?.series ?? [])
    .filter((point) => typeof point.valueNum === "number" && Number.isFinite(point.valueNum))
    .map((point) => ({ at: Number(point.at) || 0, valueNum: Number(point.valueNum) }));
  const points =
    aggregate === "sum" && mode === "cumulative" ? cumulativeMetricPoints(rawPoints) : rawPoints;
  const latest =
    aggregate === "sum" && mode === "cumulative" && points.length
      ? { valueNum: points[points.length - 1].valueNum, valueText: null, at: points[points.length - 1].at }
      : group?.latest ?? card.latest ?? null;
  const unit = group?.unit ?? card.unit;
  const ruleMeta = { kind: group?.kind ?? card.kind, unit };

  return (
    <div className="stack-sm">
      <div className="metric-detail-head">
        <div>
          <div className="ov-stat-value num">{formatMetricValue(ruleMeta, latest)}</div>
          <div className="field-hint">
            {[card.taskName, card.targetLabel].filter(Boolean).join(" · ")}
            {latest?.at ? ` · ${formatDateTime(latest.at, timezone)}` : ""}
          </div>
        </div>
        <RadioGroup aria-label="时间范围" value={days} onValueChange={setDays}>
          {RANGE_OPTIONS.map((option) => (
            <RadioGroupItem key={option.value} value={option.value}>
              <span>{option.label}</span>
            </RadioGroupItem>
          ))}
        </RadioGroup>
      </div>
      {aggregate === "sum" ? (
        <RadioGroup
          aria-label="统计口径"
          value={mode}
          onValueChange={(value) => setMode(value === "cumulative" ? "cumulative" : "raw")}
        >
          <RadioGroupItem value="raw">
            <span>{metricSeriesModeLabel("raw")}</span>
          </RadioGroupItem>
          <RadioGroupItem value="cumulative">
            <span>{metricSeriesModeLabel("cumulative")}</span>
          </RadioGroupItem>
        </RadioGroup>
      ) : null}
      <div className="field-hint">
        {[
          aggregate === "sum" ? metricSeriesModeLabel(mode) : "",
          ...(aggregate !== "sum" || mode === "raw"
            ? [
                formatMetricChange(group?.dayChange ?? card.dayChange, unit),
                group?.weekChange === null || group?.weekChange === undefined
                  ? "较上周 —"
                  : `较上周 ${Number(group.weekChange) > 0 ? "+" : ""}${formatMetricNumber(group.weekChange)}${unit ? ` ${unit}` : ""}`,
              ]
            : []),
          `${points.length} 个数据点`,
        ]
          .filter(Boolean)
          .join(" · ")}
      </div>
      {loading ? (
        <div className="hint">正在读取指标序列…</div>
      ) : error ? (
        <div className="hint is-error">{error}</div>
      ) : (group?.kind ?? card.kind) === "text" ? (
        (group?.series ?? []).length === 0 ? (
          <EmptyState inline iconName="info" title="这段时间还没有数据点" />
        ) : (
          <div className="task-detail">
            <div className="kv-list">
              {(group?.series ?? []).slice().reverse().map((point, index) => (
                <div key={`${point.at}-${index}`} className="kv">
                  <span className="kv-label num">{formatDateTime(point.at, timezone)}</span>
                  <span className="kv-value">{formatMetricValue(ruleMeta, point)}</span>
                </div>
              ))}
            </div>
          </div>
        )
      ) : (
        <LineChart points={points} unit={unit} timezone={timezone} />
      )}
    </div>
  );
}

/** 打开指标详情弹窗：30 / 90 天趋势图（SVG） */
export function openMetricChartDialog(card: MetricOverviewCard): void {
  openModal({
    title: `${card.aggregate === "sum" ? "累计求和 · " : ""}${card.ruleName || "指标"} · ${card.taskName || `任务 #${card.taskId}`}`,
    size: "lg",
    body: createElement(MetricChartView, { key: `${card.taskId}-${card.targetKey}-${card.ruleId}`, card }),
    footer: createElement(
      "div",
      { className: "dialog-actions" },
      createElement(Button, { type: "button", onClick: () => closeModal() }, "关闭"),
    ),
  });
}
