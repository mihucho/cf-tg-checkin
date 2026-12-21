/**
 * 条件步骤判定、失败分类与重试策略（纯函数）。
 *
 * 重试决策只依赖执行器返回的结构化字段（failureKind / sideEffect / retryRequested / successGuard），
 * 不匹配中文日志文案；时间相关的「本地日」用 Settings.timezone 偏移计算。
 */
import type {
  BranchAction,
  BranchThen,
  BranchWhen,
  FailureKind,
  RetryOn,
  RetryPolicy,
  Step,
  Task,
} from "./types";
import { validateSafeRegex } from "./metrics";
import { localParts } from "./schedule/time";

export const MAX_BRANCH_STEPS = 5;
export const MAX_BRANCH_PATTERN = 200;
export const MAX_RETRY_ATTEMPTS = 10;
export const MAX_RETRY_BACKOFF_MINUTES = 1440;
export const MAX_RETRY_BACKOFF_ITEMS = 10;
/** 每个任务每个本地日最多发起 5 次重试（含 branch retry-task） */
export const DAILY_RETRY_LIMIT = 5;

export const FAILURE_KINDS: FailureKind[] = [
  "timeout",
  "no-reply",
  "button-missing",
  "busy",
  "rejected",
  "auth",
  "config",
];

export const RETRY_ON_VALUES: RetryOn[] = [...FAILURE_KINDS, "any"];

export const DEFAULT_RETRY_ON: FailureKind[] = ["timeout", "no-reply", "button-missing", "busy"];

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  backoffMinutes: [5, 15, 45],
  retryOn: [...DEFAULT_RETRY_ON],
  allowSideEffectRetry: false,
};

/** 旧 autoRetry=true 的等价策略：失败后立刻再跑一次（保留历史上不拦副作用的兼容行为） */
export const LEGACY_AUTO_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 2,
  backoffMinutes: [0],
  retryOn: ["any"],
  allowSideEffectRetry: true,
};

export const BRANCH_ACTIONS: BranchAction[] = [
  "stop-ok",
  "stop-fail",
  "click",
  "send",
  "retry-task",
  "skip-next",
];

const BRANCH_CONDITION_KEYS = ["contains", "notContains", "regex", "buttonExists"] as const;
type BranchConditionKey = (typeof BRANCH_CONDITION_KEYS)[number];

const FAILURE_KIND_LABELS: Record<FailureKind, string> = {
  timeout: "超时",
  "no-reply": "无回复",
  "button-missing": "按钮缺失",
  busy: "繁忙",
  rejected: "被拒绝",
  auth: "会话失效",
  config: "配置错误",
};

const BRANCH_CONDITION_LABELS: Record<BranchConditionKey, string> = {
  contains: "回复包含",
  notContains: "回复不包含",
  regex: "回复匹配正则",
  buttonExists: "当前按钮包含",
};

function clonePolicy(policy: RetryPolicy): RetryPolicy {
  return {
    maxAttempts: policy.maxAttempts,
    backoffMinutes: [...policy.backoffMinutes],
    retryOn: [...policy.retryOn],
    allowSideEffectRetry: policy.allowSideEffectRetry === true,
  };
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function normalizeRetryOn(value: unknown): RetryOn[] {
  if (!Array.isArray(value)) return [...DEFAULT_RETRY_ON];
  const list: RetryOn[] = [];
  for (const raw of value) {
    const item = String(raw ?? "").trim().toLowerCase() as RetryOn;
    if (!RETRY_ON_VALUES.includes(item)) continue;
    if (item === "any") return ["any"];
    if (!list.includes(item)) list.push(item);
  }
  return list.length ? list : [...DEFAULT_RETRY_ON];
}

/**
 * 规范化重试策略：类型错误忽略、数值收敛到上限，缺省字段用默认值。
 * 非对象输入返回 undefined（表示没有重试策略）。
 */
export function normalizeRetryPolicy(value: unknown): RetryPolicy | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const maxAttempts = Math.floor(clampNumber(record.maxAttempts, 1, MAX_RETRY_ATTEMPTS, DEFAULT_RETRY_POLICY.maxAttempts));
  const rawBackoff = Array.isArray(record.backoffMinutes) ? record.backoffMinutes : DEFAULT_RETRY_POLICY.backoffMinutes;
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

/** 有效重试策略：新字段优先，旧 autoRetry=true 回落到等价策略 */
export function resolveRetryPolicy(task: {
  retryPolicy?: RetryPolicy | null;
  autoRetry?: boolean;
}): RetryPolicy | undefined {
  if (task.retryPolicy === null) return undefined;
  const explicit = normalizeRetryPolicy(task.retryPolicy);
  if (explicit) return explicit;
  return task.autoRetry === true ? clonePolicy(LEGACY_AUTO_RETRY_POLICY) : undefined;
}

export function legacyPolicy(): RetryPolicy {
  return clonePolicy(LEGACY_AUTO_RETRY_POLICY);
}

export function defaultPolicy(): RetryPolicy {
  return clonePolicy(DEFAULT_RETRY_POLICY);
}

/** 判断策略是否与旧 autoRetry 开关的映射完全一致（用于 PATCH autoRetry:false 的兼容清理） */
export function isLegacyAutoRetryPolicy(policy: RetryPolicy | null | undefined): boolean {
  const normalized = normalizeRetryPolicy(policy);
  return Boolean(normalized) && JSON.stringify(normalized) === JSON.stringify(legacyPolicy());
}

/** 任务是否具备幂等兜底：存在 branch stop-ok，或配置了成功关键词 */
export function hasIdempotencyGuard(task: { steps?: Step[] | null; successKeywords?: string[] | null }): boolean {
  if ((task.successKeywords ?? []).some((keyword) => Boolean(String(keyword ?? "").trim()))) return true;
  return (task.steps ?? []).some((step) => step?.type === "branch" && step.then?.action === "stop-ok");
}

/** 本地日 key（yyyy-mm-dd），用于每日重试计数 */
export function localDayKey(now: number, timezone: number): string {
  const parts = localParts(now, timezone);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

/** 第 retryAttempt 次重试（0 基）对应的退避分钟数；列表不足时取最后一项 */
export function backoffForAttempt(policy: RetryPolicy, retryAttempt: number): number {
  const list = policy.backoffMinutes.length ? policy.backoffMinutes : [0];
  const index = Math.max(0, Math.min(list.length - 1, Math.floor(retryAttempt)));
  return Math.max(0, Number(list[index] ?? 0));
}

export function isBusyText(text: string): boolean {
  return /FLOOD_WAIT|FLOOD_PREMIUM_WAIT|SLOWMODE_WAIT|FLOOD|太频繁|稍后再试|请稍后|系统繁忙|TOO MANY REQUESTS|RATE[_ ]?LIMIT/i.test(
    String(text ?? ""),
  );
}

/**
 * 从错误消息归类失败原因（只用于没有显式结构化结果的异常出口与兜底，不用于重试策略匹配文案）。
 */
export function classifyFailureMessage(message: unknown): FailureKind {
  const text = String(message ?? "");
  if (!text.trim()) return "rejected";
  if (
    /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|AUTH_KEY_DUPLICATED|SESSION_REVOKED|SESSION_EXPIRED|SESSION_PASSWORD_NEEDED|USER_DEAUTHORIZED|USER_DEACTIVATED|AUTH_RESTART|NOT LOGGED IN|还没登录|会话(?:已|过期)?失效|重新登录/i.test(
      text,
    )
  ) {
    return "auth";
  }
  if (isBusyText(text)) return "busy";
  if (/没找到按钮|没有等到带按钮|按钮不存在|BUTTON_NOT_FOUND|BUTTON_MISSING/i.test(text)) return "button-missing";
  if (
    /无法解析目标|目标为空|目标不存在|没有可执行的步骤|内容为空|未知步骤|未知的动作|配置错误|INPUT_ENTITY|COULD NOT FIND/i.test(
      text,
    )
  ) {
    return "config";
  }
  if (
    /TIMEOUT|TIMED OUT|ETIMEDOUT|ABORT|超时|时间预算|预算.*(?:用完|不足|耗尽)|BUDGET.*EXHAUSTED|连接中断|DISCONNECT|NOT CONNECTED|SOCKET|NETWORK|CLOSED|读取最新消息失败|读取点击前最新消息失败/i.test(
      text,
    )
  ) {
    return "timeout";
  }
  return "rejected";
}

/** 关键词判定失败时按回复内容归类：明确繁忙文本 → busy，否则 rejected */
export function classifyReplyFailure(texts: Array<string | null | undefined>): FailureKind {
  return texts.some((text) => isBusyText(String(text ?? ""))) ? "busy" : "rejected";
}

export function failureKindLabel(kind: FailureKind | undefined): string {
  return kind ? FAILURE_KIND_LABELS[kind] ?? kind : "未知";
}

export function describeDelay(delayMs: number): string {
  if (delayMs <= 0) return "立即";
  const minutes = delayMs / 60_000;
  if (Number.isInteger(minutes)) return `${minutes} 分钟后`;
  return `${Math.round(minutes * 10) / 10} 分钟后`;
}

function conditionEntry(when: BranchWhen | null | undefined): { key: BranchConditionKey; value: string } | null {
  if (!when || typeof when !== "object") return null;
  for (const key of BRANCH_CONDITION_KEYS) {
    const raw = when[key];
    if (typeof raw !== "string" || !raw.trim()) continue;
    // 正则首尾空格属于模式本身；关键词条件才裁剪首尾空白
    return { key, value: key === "regex" ? raw : raw.trim() };
  }
  return null;
}

export function describeBranchCondition(when: BranchWhen | null | undefined): string {
  const entry = conditionEntry(when);
  if (!entry) return "无条件";
  return `${BRANCH_CONDITION_LABELS[entry.key]}「${entry.value}」`;
}

export function describeBranchAction(then: BranchThen | null | undefined): string {
  const action = then?.action;
  switch (action) {
    case "stop-ok":
      return "判成功并停止";
    case "stop-fail":
      return "判失败并停止";
    case "click":
      return then?.text
        ? `点击「${then.text}」后继续`
        : `点击 [${then?.row ?? "?"},${then?.column ?? "?"}] 后继续`;
    case "send":
      return `发送「${then?.text ?? ""}」后继续`;
    case "retry-task":
      return "稍后重试整任务";
    case "skip-next":
      return "跳过下一步";
    default:
      return "无动作";
  }
}

/** 按钮文本匹配：精确一致，或去掉空格/图标/标点后包含 */
export function buttonTextMatches(buttonText: string, wanted: string): boolean {
  const target = String(buttonText ?? "").trim();
  const query = String(wanted ?? "").trim();
  if (!query) return false;
  if (target === query) return true;
  const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const normalizedQuery = normalize(query);
  if (!normalizedQuery) return false;
  return normalize(target).includes(normalizedQuery) || target.toLowerCase().includes(query.toLowerCase());
}

export interface BranchContext {
  /** 上一步的回复全文；没有回复时为 null */
  replyText: string | null;
  /** 当前按钮文本列表 */
  buttons: string[];
}

export interface BranchEvaluation {
  matched: boolean;
  conditionLabel: string;
  actionLabel: string;
  reason?: string;
}

/**
 * 判定条件步骤：看「上一步回复 + 当前按钮」。
 * 文本类条件在没有上一步回复时一律不命中；buttonExists 只看当前按钮。
 */
export function evaluateBranch(
  step: Pick<Step, "when" | "then">,
  context: BranchContext,
): BranchEvaluation {
  const conditionLabel = describeBranchCondition(step.when);
  const actionLabel = describeBranchAction(step.then);
  const entry = conditionEntry(step.when);
  if (!entry) return { matched: false, conditionLabel, actionLabel, reason: "条件为空" };
  const reply = context.replyText;
  if (entry.key === "contains") {
    if (!reply) return { matched: false, conditionLabel, actionLabel, reason: "没有上一步回复" };
    return { matched: reply.includes(entry.value), conditionLabel, actionLabel };
  }
  if (entry.key === "notContains") {
    if (!reply) return { matched: false, conditionLabel, actionLabel, reason: "没有上一步回复" };
    return { matched: !reply.includes(entry.value), conditionLabel, actionLabel };
  }
  if (entry.key === "regex") {
    if (!reply) return { matched: false, conditionLabel, actionLabel, reason: "没有上一步回复" };
    try {
      return { matched: new RegExp(entry.value).test(reply), conditionLabel, actionLabel };
    } catch {
      return { matched: false, conditionLabel, actionLabel, reason: "正则无效" };
    }
  }
  if (!context.buttons.length) {
    return { matched: false, conditionLabel, actionLabel, reason: "没有当前按钮" };
  }
  return {
    matched: context.buttons.some((text) => buttonTextMatches(text, entry.value)),
    conditionLabel,
    actionLabel,
  };
}

/** 校验分支正则（不要求捕获组） */
export function validateBranchRegex(input: unknown): { ok: true; pattern: string } | { ok: false; error: string } {
  return validateSafeRegex(input, { requireCapturingGroup: false });
}

export interface RetryDecisionInput {
  task: {
    retryPolicy?: RetryPolicy | null;
    autoRetry?: boolean;
    steps?: Step[] | null;
    successKeywords?: string[] | null;
    retryAttempt?: number;
    retryDay?: string | null;
    retryCountDay?: number;
  };
  outcome: {
    ok: boolean;
    failureKind?: FailureKind;
    sideEffect?: boolean;
    retryRequested?: boolean;
    successGuard?: boolean;
  };
  /** 多目标任务中已有任意目标成功：不再整任务重试 */
  hasSuccessfulTarget?: boolean;
  now: number;
  timezone: number;
}

export type RetryDecision =
  | { action: "none"; reason: string }
  | {
      action: "retry";
      retryAt: number;
      /** 即将安排的是第几次重试（1 基） */
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      backoffMinutes: number;
      /** 写入 retry_count_day 的当日累计值 */
      countDay: number;
      day: string;
      failureKind?: FailureKind;
    };

/**
 * 判断本次失败是否应安排重试。
 *
 * 顺序：成功/幂等成功护栏 → 多目标已有成功 → 策略存在性 → 分类与副作用边界 → 次数上限 → 每日上限。
 * branch retry-task 是显式要求重试，跳过 retryOn 与副作用拦截，但仍受次数与每日上限约束。
 */
export function decideRetry(input: RetryDecisionInput): RetryDecision {
  const { task, outcome } = input;
  if (outcome.ok) return { action: "none", reason: "success" };
  if (outcome.successGuard) return { action: "none", reason: "success-guard" };
  if (input.hasSuccessfulTarget) return { action: "none", reason: "partial-success" };

  const explicitRetry = outcome.retryRequested === true;
  const policy = explicitRetry
    ? resolveRetryPolicy(task) ?? defaultPolicy()
    : resolveRetryPolicy(task);
  if (!policy) return { action: "none", reason: "no-policy" };

  if (!explicitRetry) {
    if (!outcome.failureKind) return { action: "none", reason: "unknown-failure" };
    const allowed = policy.retryOn.includes("any") || policy.retryOn.includes(outcome.failureKind);
    if (!allowed) return { action: "none", reason: "not-in-retry-on" };
    // allowSideEffectRetry 是显式可执行配置（旧 autoRetry 迁移时置 true）；默认不允许副作用重试
    if (outcome.sideEffect === true && policy.allowSideEffectRetry !== true && !hasIdempotencyGuard(task)) {
      return { action: "none", reason: "side-effect" };
    }
  }

  const attempt = Math.max(0, Math.floor(Number(task.retryAttempt ?? 0) || 0));
  if (attempt + 1 >= policy.maxAttempts) return { action: "none", reason: "attempts-exhausted" };

  const day = localDayKey(input.now, input.timezone);
  const countDay = task.retryDay === day ? Math.max(0, Number(task.retryCountDay ?? 0) || 0) : 0;
  if (countDay >= DAILY_RETRY_LIMIT) return { action: "none", reason: "daily-limit" };

  const backoffMinutes = backoffForAttempt(policy, attempt);
  const delayMs = Math.round(backoffMinutes * 60_000);
  return {
    action: "retry",
    retryAt: input.now + delayMs,
    attempt: attempt + 1,
    maxAttempts: policy.maxAttempts,
    delayMs,
    backoffMinutes,
    countDay: countDay + 1,
    day,
    ...(outcome.failureKind ? { failureKind: outcome.failureKind } : {}),
  };
}

export interface DueTaskEntry {
  task: Task;
  /** true = 来自 retry_at 的重试队列（护栏按重试语义放行） */
  retry: boolean;
}

/** 合并到期任务与到期重试，按任务 id 去重；同一任务两批都命中时按重试语义执行 */
export function mergeDueTasks(normalTasks: Task[], retryTasks: Task[]): DueTaskEntry[] {
  const merged = new Map<number, DueTaskEntry>();
  for (const task of normalTasks) merged.set(task.id, { task, retry: false });
  for (const task of retryTasks) merged.set(task.id, { task, retry: true });
  return [...merged.values()];
}
