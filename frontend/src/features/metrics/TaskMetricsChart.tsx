import { useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";
import { formatDateTime } from "@/app/format";
import { formatMetricNumber } from "./format";
import {
  applyMetricSeriesMode,
  metricAggregateLabel,
  metricSeriesModeLabel,
  type TaskMetricSeries,
  type TaskMetricSeriesMode,
} from "./taskSeries";

const CHART_WIDTH = 640;
const CHART_HEIGHT = 232;
const PAD_LEFT = 58;
const PAD_RIGHT = 20;
const PAD_TOP = 18;
const PAD_BOTTOM = 38;
const PLOT_W = CHART_WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_H = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;
const MAX_DOTS = 180;
const TOOLTIP_H = 30;
const HIT_RADIUS = 11;
const TOOLTIP_PAD_X = 10;
const TOOLTIP_DATE_GAP = 10;
const TOOLTIP_VALUE_GAP = 5;

/** 估算 SVG 文本宽度，给悬浮提示框按内容收窄，避免右侧留白 */
function estimateTextWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const char of text) {
    width += (char.codePointAt(0) ?? 0) > 0x2e80 ? fontSize : fontSize * 0.52;
  }
  return Math.ceil(width);
}

/**
 * 单个指标系列的趋势图：由任务详情用统一标签页切换展示，
 * 每个指标使用自己的真实 y 轴刻度与单位；悬停图表显示最近数据点的时间与数值。
 */
export function TaskMetricsChart({
  series,
  timezone,
  mode = "raw",
}: {
  series: TaskMetricSeries;
  timezone: number;
  mode?: TaskMetricSeriesMode;
}) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  useEffect(() => {
    setHoverIndex(null);
  }, [series.key, mode]);
  const view = applyMetricSeriesMode(series, mode);
  if (!view.points.length) return null;

  const values = view.points.map((point) => point.valueNum);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min;
  const minAt = view.points[0].at;
  const maxAt = view.points[view.points.length - 1].at;
  const xOf = (at: number) =>
    minAt === maxAt ? PAD_LEFT + PLOT_W / 2 : PAD_LEFT + ((at - minAt) / (maxAt - minAt)) * PLOT_W;
  const yOf = (value: number) => {
    const ratio = span === 0 ? 0.5 : (value - min) / span;
    return PAD_TOP + (1 - ratio) * PLOT_H;
  };
  const unitSuffix = view.unit ? ` ${view.unit}` : "";
  const ticks =
    min === max
      ? [{ ratio: 0.5, label: `${formatMetricNumber(min)}${unitSuffix}` }]
      : [1, 0.5, 0].map((ratio) => ({
          ratio,
          label: `${formatMetricNumber(min + span * ratio)}${unitSuffix}`,
        }));
  const timeTicks =
    minAt === maxAt
      ? [{ x: PAD_LEFT + PLOT_W / 2, anchor: "middle" as const, at: minAt }]
      : [
          { x: PAD_LEFT, anchor: "start" as const, at: minAt },
          { x: PAD_LEFT + PLOT_W / 2, anchor: "middle" as const, at: minAt + (maxAt - minAt) / 2 },
          { x: PAD_LEFT + PLOT_W, anchor: "end" as const, at: maxAt },
        ];
  const coords = view.points.map((point) => ({
    x: xOf(point.at),
    y: yOf(point.valueNum),
    at: point.at,
    valueNum: point.valueNum,
  }));
  const polyline = coords.map((coord) => `${coord.x.toFixed(1)},${coord.y.toFixed(1)}`).join(" ");
  const latestCoord = coords[coords.length - 1];
  const dots = coords.length <= MAX_DOTS ? coords : [latestCoord];
  const hoverCoord =
    hoverIndex !== null && hoverIndex >= 0 && hoverIndex < coords.length ? coords[hoverIndex] : null;
  const hoverDate = hoverCoord ? formatDateTime(hoverCoord.at, timezone) : "";
  const hoverValue = hoverCoord ? `${formatMetricNumber(hoverCoord.valueNum)}${unitSuffix}` : "";
  const dateWidth = estimateTextWidth(hoverDate, 10.5);
  const valueWidth = estimateTextWidth(hoverValue, 11.5);
  const tooltipW = hoverCoord
    ? TOOLTIP_PAD_X * 2 + dateWidth + TOOLTIP_DATE_GAP + 3 + TOOLTIP_VALUE_GAP + valueWidth
    : 0;
  const tooltipX = hoverCoord
    ? Math.min(Math.max(hoverCoord.x - tooltipW / 2, PAD_LEFT), CHART_WIDTH - PAD_RIGHT - tooltipW)
    : 0;
  const tooltipAbove = hoverCoord ? hoverCoord.y - TOOLTIP_H - 10 >= PAD_TOP : true;
  const tooltipY = hoverCoord ? (tooltipAbove ? hoverCoord.y - TOOLTIP_H - 10 : hoverCoord.y + 12) : 0;
  const tooltipDotX = tooltipX + TOOLTIP_PAD_X + dateWidth + TOOLTIP_DATE_GAP;
  const tooltipValueX = tooltipDotX + 3 + TOOLTIP_VALUE_GAP;
  const modeLabel =
    view.aggregate === "sum" ? metricSeriesModeLabel(mode) : metricAggregateLabel(view.aggregate);
  const ariaLabel = `指标趋势图：${view.name}，${modeLabel}，最新 ${view.latestLabel}`;

  const handlePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const svgX = ((event.clientX - rect.left) / rect.width) * CHART_WIDTH;
    const svgY = ((event.clientY - rect.top) / rect.height) * CHART_HEIGHT;
    if (svgX < PAD_LEFT || svgX > CHART_WIDTH - PAD_RIGHT || svgY < PAD_TOP || svgY > PAD_TOP + PLOT_H) {
      setHoverIndex(null);
      return;
    }
    let nearest = 0;
    let nearestDistance = Infinity;
    coords.forEach((coord, index) => {
      const distance = Math.abs(coord.x - svgX);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearest = index;
      }
    });
    setHoverIndex(nearest);
  };

  return (
    <div className="task-metric-chart">
      <div className="metric-chart-scroll">
        <svg
          className="metric-chart-svg"
          viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
          role="img"
          aria-label={ariaLabel}
          onPointerMove={handlePointerMove}
          onPointerLeave={() => setHoverIndex(null)}
        >
          {ticks.map((tick, tickIndex) => {
            const y = PAD_TOP + (1 - tick.ratio) * PLOT_H;
            return (
              <g key={`${tickIndex}-${tick.label}`}>
                <line
                  x1={PAD_LEFT}
                  y1={y}
                  x2={CHART_WIDTH - PAD_RIGHT}
                  y2={y}
                  className="metric-chart-grid"
                  vectorEffect="non-scaling-stroke"
                />
                <text x={PAD_LEFT - 10} y={y + 4} textAnchor="end" className="metric-chart-axis">
                  {tick.label}
                </text>
              </g>
            );
          })}
          <line
            x1={PAD_LEFT}
            y1={PAD_TOP + PLOT_H}
            x2={CHART_WIDTH - PAD_RIGHT}
            y2={PAD_TOP + PLOT_H}
            className="metric-chart-axis-line"
            vectorEffect="non-scaling-stroke"
          />
          {coords.length > 1 ? (
            <polyline
              points={polyline}
              className="metric-chart-line"
              fill="none"
              vectorEffect="non-scaling-stroke"
              style={{ color: view.color }}
            />
          ) : null}
          {dots.map((coord, dotIndex) => {
            const isLatest = coord === latestCoord;
            const isHovered = coord === hoverCoord;
            return (
              <circle
                key={`${view.key}-${dotIndex}-${coord.at}`}
                cx={coord.x.toFixed(1)}
                cy={coord.y.toFixed(1)}
                r={isLatest || isHovered ? 4 : 2.4}
                className="metric-chart-dot"
                style={{ color: view.color }}
              />
            );
          })}
          {hoverCoord ? (
            <line
              x1={hoverCoord.x}
              y1={PAD_TOP}
              x2={hoverCoord.x}
              y2={PAD_TOP + PLOT_H}
              className="metric-chart-hover-line"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
          {coords.map((coord, index) => (
            <circle
              key={`hit-${view.key}-${index}-${coord.at}`}
              cx={coord.x.toFixed(1)}
              cy={coord.y.toFixed(1)}
              r={HIT_RADIUS}
              className="metric-chart-hit"
              tabIndex={0}
              role="img"
              aria-label={`${formatDateTime(coord.at, timezone)}，${formatMetricNumber(coord.valueNum)}${unitSuffix}`}
              onFocus={() => setHoverIndex(index)}
              onBlur={() => setHoverIndex((current) => (current === index ? null : current))}
            />
          ))}
          {hoverCoord ? (
            <g className="metric-chart-tooltip" pointerEvents="none">
              <rect
                x={tooltipX}
                y={tooltipY}
                width={tooltipW}
                height={TOOLTIP_H}
                rx="9"
                className="metric-chart-tooltip-bg"
              />
              <text x={tooltipX + TOOLTIP_PAD_X} y={tooltipY + 19} className="metric-chart-tooltip-date">
                {hoverDate}
              </text>
              <circle cx={tooltipDotX} cy={tooltipY + 15} r="3" style={{ fill: series.color }} />
              <text x={tooltipValueX} y={tooltipY + 19} className="metric-chart-tooltip-value">
                {hoverValue}
              </text>
            </g>
          ) : null}
          {timeTicks.map((tick) => (
            <text
              key={`${tick.anchor}-${tick.at}`}
              x={tick.x}
              y={CHART_HEIGHT - 12}
              textAnchor={tick.anchor}
              className="metric-chart-axis"
            >
              {formatDateTime(tick.at, timezone)}
            </text>
          ))}
        </svg>
      </div>
    </div>
  );
}
