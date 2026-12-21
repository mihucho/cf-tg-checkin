import type { RetryPolicy } from "../../app/types";

export interface RetryPolicyFormState {
  retryEnabled: boolean;
  retryMaxAttempts: number;
  retryBackoff: string;
  retryOn: string[];
  retryAllowSideEffect: boolean;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * 编辑器表单 → 保存载荷里的 retryPolicy。
 * 关闭重试时返回 null（而不是 undefined）：JSON 序列化必须保留字段，
 * 让 PATCH 能显式清除服务端已有的重试策略。
 */
export function buildRetryPolicyPayload(model: RetryPolicyFormState): RetryPolicy | null {
  if (!model.retryEnabled) return null;
  const maxAttempts = clampInt(model.retryMaxAttempts, 1, 10, 3);
  const parts = String(model.retryBackoff || "")
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const backoffMinutes = parts.map((item) => Number(item));
  if (!backoffMinutes.length || backoffMinutes.some((value) => !Number.isFinite(value) || value < 0 || value > 1440)) {
    throw new Error("重试退避请填写 0–1440 的非负分钟数，用逗号分隔，例如 5,15,45");
  }
  if (backoffMinutes.length > 10) throw new Error("重试退避最多 10 项");
  const retryOn = [...new Set(model.retryOn.filter(Boolean))];
  if (!retryOn.length) throw new Error("至少选择一个重试条件");
  return {
    maxAttempts,
    backoffMinutes,
    retryOn,
    allowSideEffectRetry: Boolean(model.retryAllowSideEffect),
  };
}
