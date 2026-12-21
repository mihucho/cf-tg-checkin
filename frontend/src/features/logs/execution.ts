import type { LogEntry } from "../../app/types";

const EXECUTION_LOG_SOURCES = new Set(["auto", "manual", "trigger"]);
const SYSTEM_LOG_HINT = /跳过|登记目标|触发器|调度出错|管理员 ID|自动补全|首次轮询/;

/**
 * 是否是一次真正的任务执行：
 * 只认 auto / manual / trigger 三种来源；system、webhook（通道管理与消息投递）、monitor 都不算任务执行。
 * 老日志没有 source 时退回文案启发式判断。
 */
export function isExecutionLog(log: LogEntry): boolean {
  if (log.source) return EXECUTION_LOG_SOURCES.has(log.source);
  return !SYSTEM_LOG_HINT.test(log.message || "");
}
