/**
 * 「这次该不该跑」的判定（纯函数）。
 *
 * 所有"跳过"的规则都有返回值、有原因，agent 只负责记日志和顺延排期；
 * 独立成纯函数便于单测（窗口连发 / 一天多次等边界都在 tests/guard.test.ts）。
 */
import type { LogEntry, Task } from "../types";
import { computeNextRun, isSameLocalDay } from "./time";

export type SkipReason = "not-due" | "already-ran-today" | "too-soon" | "disabled";

/** 连续失败达到阈值就自动暂停任务，避免每天失败还一直试 */
export const FAIL_STREAK_THRESHOLD = 3;

export function shouldAutoPause(failStreak: number, threshold = FAIL_STREAK_THRESHOLD): boolean {
  return Number.isFinite(failStreak) && failStreak >= threshold;
}

export interface RunDecision {
  run: boolean;
  reason?: SkipReason;
  /** 跳过时建议的下一次执行时间（跳过窗口/当天重复时用） */
  nextRunAt?: number;
  detail?: string;
}

export interface RunDecisionOptions {
  /** 手动触发（界面按钮 / Telegram 命令）：无条件执行 */
  manual?: boolean;
  /** 到期重试（retry_at <= now）：跳过 already-ran-today / too-soon，仍要求任务启用 */
  retry?: boolean;
  /** 同一任务两次执行的最小间隔（默认 45 秒，保护 interval 类任务） */
  minGapMs?: number;
}

const DEFAULT_MIN_GAP_MS = 45_000;

/**
 * 判定规则（按顺序）：
 *  1. 手动触发 → 直接跑
 *  2. 没到点 → 不跑（不改排期）
 *  3. daily / window / once：**今天已经跑过 → 跳过**（语义就是每天一条，硬约束）
 *  4. 距离上次执行不足 minGap → 跳过（防止任何调度误差造成连发）
 */
export function decideRun(
  task: Task,
  now: number,
  timezone: number,
  options: RunDecisionOptions = {},
): RunDecision {
  if (options.manual) return { run: true };

  if (options.retry) {
    if (!task.enabled) return { run: false, reason: "disabled", detail: "任务已停用" };
    return { run: true };
  }

  if (task.nextRunAt === null || task.nextRunAt === undefined || task.nextRunAt > now) {
    return { run: false, reason: "not-due" };
  }

  const oncePerDay = task.schedule.kind !== "interval";
  // 只有定时执行计入「今天已经跑过」；lastRunSource 缺省时按定时处理。
  const lastScheduledRunAt = task.lastRunSource === "manual" ? null : task.lastRunAt;
  if (oncePerDay && lastScheduledRunAt && isSameLocalDay(lastScheduledRunAt, now, timezone)) {
    return {
      run: false,
      reason: "already-ran-today",
      nextRunAt: computeNextRun(task.schedule, now, timezone, { afterExecution: true }),
      detail: "daily / window / once 一天只跑一次",
    };
  }

  const minGap = options.minGapMs ?? DEFAULT_MIN_GAP_MS;
  if (task.lastRunAt && now - task.lastRunAt < minGap) {
    return {
      run: false,
      reason: "too-soon",
      nextRunAt: computeNextRun(task.schedule, now, timezone, { afterExecution: true }),
      detail: `${Math.round((now - task.lastRunAt) / 1000)} 秒前刚执行过`,
    };
  }

  return { run: true };
}

/**
 * 链式重试：从本轮执行的日志里挑出「失败 + 开了自动重试」的任务（保持原顺序）。
 *
 * 只看本轮日志和任务快照，不看任务当前是否还启用 —— 第一轮失败可能已经触发
 * 自动暂停（或 once 任务已停用），调用方要按最新任务状态复查后再重试。
 */
export function pickRetryTasks(tasks: Task[], logs: LogEntry[]): Task[] {
  const failed = new Set(
    logs.filter((log) => !log.ok && log.taskId !== null && log.taskId !== undefined).map((log) => log.taskId),
  );
  if (!failed.size) return [];
  return tasks.filter((task) => failed.has(task.id) && task.autoRetry === true);
}
