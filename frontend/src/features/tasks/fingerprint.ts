/**
 * 前端重复任务检测指纹：与后端 taskFingerprint + findDuplicateTask 保持同一口径。
 *
 * 覆盖全部可执行配置（目标/话题、调度、步骤、提取规则可执行字段、归一化后的重试策略）
 * 加任务名称；只有行为相同的任务才判为重复。重试策略归一化规则必须与 backend/flow.ts 一致。
 */
import type { ExtractRule, RetryPolicy, Target, TaskSchedule, TaskStep } from "../../app/types";

export interface FingerprintTaskLike {
  name?: string | null;
  target?: Target | null;
  targets?: Target[] | null;
  threadId?: number | null;
  schedule?: TaskSchedule | null;
  steps?: TaskStep[] | null;
  extractRules?: ExtractRule[] | null;
  retryPolicy?: RetryPolicy | null;
  autoRetry?: boolean;
}

const FAILURE_KINDS = ["timeout", "no-reply", "button-missing", "busy", "rejected", "auth", "config"] as const;
const RETRY_ON_VALUES = new Set<string>([...FAILURE_KINDS, "any"]);
const DEFAULT_RETRY_ON = ["timeout", "no-reply", "button-missing", "busy"];
const MAX_RETRY_ATTEMPTS = 10;
const MAX_RETRY_BACKOFF_MINUTES = 1440;
const MAX_RETRY_BACKOFF_ITEMS = 10;
const DEFAULT_MAX_ATTEMPTS = 3;
const LEGACY_AUTO_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 2,
  backoffMinutes: [0],
  retryOn: ["any"],
  allowSideEffectRetry: true,
};

function clonePolicy(policy: RetryPolicy): RetryPolicy {
  return {
    maxAttempts: policy.maxAttempts,
    backoffMinutes: [...(policy.backoffMinutes ?? [])],
    retryOn: [...(policy.retryOn ?? [])],
    allowSideEffectRetry: policy.allowSideEffectRetry === true,
  };
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function normalizeRetryOn(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_RETRY_ON];
  const list: string[] = [];
  for (const raw of value) {
    const item = String(raw ?? "").trim().toLowerCase();
    if (!RETRY_ON_VALUES.has(item)) continue;
    if (item === "any") return ["any"];
    if (!list.includes(item)) list.push(item);
  }
  return list.length ? list : [...DEFAULT_RETRY_ON];
}

function normalizeRetryPolicy(value: unknown): RetryPolicy | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const maxAttempts = Math.floor(
    clampNumber(record.maxAttempts, 1, MAX_RETRY_ATTEMPTS, DEFAULT_MAX_ATTEMPTS),
  );
  const rawBackoff = Array.isArray(record.backoffMinutes)
    ? record.backoffMinutes
    : [5, 15, 45];
  const backoffMinutes = rawBackoff
    .slice(0, MAX_RETRY_BACKOFF_ITEMS)
    .map((item) => {
      const parsed = Number(item);
      return Number.isFinite(parsed) && parsed >= 0 ? Math.min(MAX_RETRY_BACKOFF_MINUTES, parsed) : Number.NaN;
    })
    .filter((item) => Number.isFinite(item));
  return {
    maxAttempts,
    backoffMinutes: backoffMinutes.length ? backoffMinutes : [0],
    retryOn: normalizeRetryOn(record.retryOn),
    allowSideEffectRetry: record.allowSideEffectRetry === true,
  };
}

function targetKeyOf(target: Target | null | undefined, inheritedThreadId: number | null | undefined): string {
  if (!target) return "";
  const handle = String(target.username || target.id || "").toLowerCase();
  const threadId = target.threadId ?? inheritedThreadId ?? "";
  return `${handle}#${threadId}`;
}

/** 与后端 taskFingerprint + findDuplicateTask 等价的去重 key（末尾包含任务名称） */
export function taskDuplicateKey(task: FingerprintTaskLike): string {
  const targetsKey = (task.targets ?? []).map((target) => targetKeyOf(target, task.threadId)).join(",");
  const extractKey = (task.extractRules ?? []).map((rule) => ({
    name: rule.name,
    kind: rule.kind,
    pattern: rule.pattern,
  }));
  const retryPolicyCleared = task.retryPolicy === null;
  const retryKey =
    normalizeRetryPolicy(task.retryPolicy) ??
    (!retryPolicyCleared && task.autoRetry === true ? clonePolicy(LEGACY_AUTO_RETRY_POLICY) : null);
  return [
    targetKeyOf(task.target, task.threadId),
    targetsKey,
    JSON.stringify(task.schedule ?? {}),
    JSON.stringify(task.steps ?? []),
    JSON.stringify(extractKey),
    JSON.stringify(retryKey),
    task.name ?? "",
  ].join("|");
}
