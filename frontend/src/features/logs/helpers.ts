import { serverNow, toMillis, timezoneOffset } from "@/app/format";
import { getState } from "@/app/store";
import type { LogEntry } from "@/app/types";

export const LOG_SOURCE_LABEL: Record<string, string> = {
  auto: "自动",
  manual: "手动",
  trigger: "指令",
  system: "系统",
};

const SYSTEM_LOG_HINT = /跳过|登记目标|触发器|调度出错|管理员 ID|自动补全|首次轮询/;

/** 是否是一次真正的执行（排除跳过/登记/调度报警这类系统事件；老日志没有 source 只能按文案判断） */
export function isExecutionLog(log: LogEntry): boolean {
  if (log.source) return log.source !== "system";
  return !SYSTEM_LOG_HINT.test(log.message || "");
}

export interface LogFixAction {
  label: string;
  href?: string;
  taskId?: number | null;
  retry?: boolean;
}

/** 常见错误 → 用户可以点的那一下 */
export function logFixAction(log: LogEntry): LogFixAction | null {
  const text = `${log.message || ""} ${log.detail || ""}`;
  if (/还没登录\s*Telegram|未登录/.test(text)) {
    return { label: "去登录", href: "#/account" };
  }
  if (/无法解析目标|找不到签到目标/.test(text)) {
    return { label: "编辑任务", taskId: log.taskId };
  }
  if (/未匹配到关键词/.test(text)) {
    return { label: "调整关键词", taskId: log.taskId };
  }
  if (/触发器轮询失败|连接中断|Disconnected|disconnected/.test(text)) {
    return { label: "重试一次", retry: true };
  }
  return null;
}

/** 按设置里的时区偏移计算自然日 key */
export function logDayKey(ms: number, timezone = timezoneOffset(getState().data?.settings)): string {
  const date = new Date(ms + timezone * 3_600_000);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

/** 自然日标题：今天 / 昨天 / M月D日 / YYYY年M月D日 */
export function logDayLabel(key: string, ms: number, timezone = timezoneOffset(getState().data?.settings)): string {
  const now = serverNow();
  if (key === logDayKey(now, timezone)) return "今天";
  if (key === logDayKey(now - 86_400_000, timezone)) return "昨天";
  const date = new Date(ms + timezone * 3_600_000);
  const today = new Date(now + timezone * 3_600_000);
  const monthDay = `${date.getUTCMonth() + 1}月${date.getUTCDate()}日`;
  return date.getUTCFullYear() === today.getUTCFullYear() ? monthDay : `${date.getUTCFullYear()}年${monthDay}`;
}

/** 生成页码序列：1 … 4 5 [6] 7 8 … 20 */
export function pageNumbers(current: number, total: number): Array<number | "…"> {
  if (total <= 7) return Array.from({ length: total }, (_, index) => index + 1);
  const pages = new Set([1, total, current, current - 1, current + 1, current - 2, current + 2]);
  const sorted = [...pages].filter((page) => page >= 1 && page <= total).sort((a, b) => a - b);
  const result: Array<number | "…"> = [];
  let previous = 0;
  for (const page of sorted) {
    if (previous && page - previous > 1) result.push("…");
    result.push(page);
    previous = page;
  }
  return result;
}

/** 当前筛选条件的一句话描述 */
export function filterSummary(): string {
  const state = getState();
  const parts: string[] = [];
  if (state.logLevel === "ok") parts.push("只看成功");
  if (state.logLevel === "fail") parts.push("只看失败");
  if (state.logTaskId) {
    const task = (state.data?.tasks || []).find((item) => String(item.id) === String(state.logTaskId));
    parts.push(`任务 #${state.logTaskId}${task ? ` ${task.name}` : ""}`);
  }
  if (state.logSinceHours) {
    const labels: Record<number, string> = { 1: "近 1 小时", 24: "近 24 小时", 168: "近 7 天" };
    parts.push(labels[state.logSinceHours] || `近 ${state.logSinceHours} 小时`);
  }
  if (state.logQuery) parts.push(`搜索「${state.logQuery}」`);
  return parts.length ? `（${parts.join(" · ")}）` : "";
}

export function logAtMillis(log: LogEntry): number {
  return toMillis(log.at) || serverNow();
}
