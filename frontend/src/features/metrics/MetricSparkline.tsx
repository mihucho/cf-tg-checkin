import type { MetricSeriesPoint } from "@/app/types";

/** 迷你趋势线：纯 SVG，不引入图表库 */
export function MetricSparkline({
  points,
  width = 132,
  height = 38,
}: {
  points: MetricSeriesPoint[];
  width?: number;
  height?: number;
}) {
  const numeric = (points || [])
    .map((point) => point.valueNum)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (!numeric.length) {
    return <span className="muted small">暂无趋势</span>;
  }
  const min = Math.min(...numeric);
  const max = Math.max(...numeric);
  const span = max - min || Math.max(Math.abs(max), 1);
  const padY = 4;
  const usable = height - padY * 2;
  const step = numeric.length > 1 ? width / (numeric.length - 1) : 0;
  const coords = numeric.map((value, index) => {
    const x = numeric.length > 1 ? index * step : width / 2;
    const y = height - padY - ((value - min) / span) * usable;
    return [x, y] as const;
  });
  const polyline = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const first = coords[0];
  const last = coords[coords.length - 1];
  const area = `${first[0].toFixed(1)},${height} ${polyline} ${last[0].toFixed(1)},${height}`;
  return (
    <svg
      className="metric-spark"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`共 ${numeric.length} 个数据点，最近值 ${numeric[numeric.length - 1]}`}
    >
      {numeric.length > 1 ? <polygon points={area} className="metric-spark-area" /> : null}
      {numeric.length > 1 ? (
        <polyline points={polyline} className="metric-spark-line" fill="none" vectorEffect="non-scaling-stroke" />
      ) : null}
      <circle cx={last[0].toFixed(1)} cy={last[1].toFixed(1)} r="2.4" className="metric-spark-dot" />
    </svg>
  );
}
