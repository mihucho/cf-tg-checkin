/** 指标值的展示与格式化（前端只做格式化，不自己推导数据） */

export interface MetricRuleLike {
  kind?: string | null;
  unit?: string | null;
}

export interface MetricValueLike {
  valueNum?: number | null;
  valueText?: string | null;
}

export function formatMetricNumber(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return String(Math.round(number * 1_000_000) / 1_000_000);
}

export function formatMetricValue(
  rule: MetricRuleLike | null | undefined,
  value: MetricValueLike | null | undefined,
): string {
  if (!value) return "—";
  const unit = rule?.unit ? ` ${rule.unit}` : "";
  if (rule?.kind === "text") {
    const text = value.valueText ?? "";
    return text ? `${text}${unit}` : "—";
  }
  const number = formatMetricNumber(value.valueNum);
  return number === "—" ? "—" : `${number}${unit}`;
}

export function formatMetricChange(delta: number | null | undefined, unit?: string | null): string {
  if (delta === null || delta === undefined) return "较昨日 —";
  const rounded = Math.round(Number(delta) * 1_000_000) / 1_000_000;
  if (!Number.isFinite(rounded)) return "较昨日 —";
  const sign = rounded > 0 ? "+" : "";
  const suffix = unit ? ` ${unit}` : "";
  return `较昨日 ${sign}${rounded}${suffix}`;
}

export function metricChangeTone(delta: number | null | undefined): "up" | "down" | "flat" {
  if (delta === null || delta === undefined || !Number.isFinite(Number(delta))) return "flat";
  if (Number(delta) > 0) return "up";
  if (Number(delta) < 0) return "down";
  return "flat";
}
