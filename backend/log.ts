/**
 * 日志写入的统一构造与默认值。
 *
 * 所有日志写入（任务执行、系统事件、监控、Webhook、指令）都经 `Store.addLog` →
 * `buildLogEntry` 归一化，调用方只需要写关心的字段，避免漏填 taskId / source / detail
 * 或各自约定不同的默认值。
 */
import type { LogEntry } from "./types";

/** 日志写入入参：除 message 外均可省略，由 buildLogEntry 补齐默认值 */
export type LogInput = Pick<LogEntry, "message"> &
  Partial<Omit<LogEntry, "id" | "message">>;

/**
 * 构造待落库的日志条目。
 * @param input 调用方给出的字段
 * @param now 默认写入时间（未传 at 时使用）
 * @returns 字段完整、可直接写 SQL 的日志（不含自增 id）
 */
export function buildLogEntry(input: LogInput, now = Date.now()): Omit<LogEntry, "id"> {
  const ok = input.ok ?? true;
  return {
    taskId: input.taskId ?? null,
    taskName: input.taskName ?? null,
    at: input.at ?? now,
    ok,
    level: input.level ?? (ok ? "info" : "warn"),
    message: input.message,
    detail: input.detail ?? null,
    source: input.source ?? "system",
    durationMs: input.durationMs ?? null,
  };
}
