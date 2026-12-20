import { api } from "@/app/api";
import { refreshState, loadLogs, reloadLogsFromFirstPage } from "@/app/actions";
import { confirmDialog, toast } from "@/app/feedback";
import { setState } from "@/app/store";

export { loadLogs, reloadLogsFromFirstPage };

/** 清空所有执行记录（先确认；成功后再刷新状态） */
export async function clearLogs(): Promise<void> {
  const ok = await confirmDialog({
    title: "清空日志",
    message: "将删除所有执行记录。任务和设置不受影响。",
    confirmLabel: "清空日志",
    danger: true,
  });
  if (!ok) return;
  try {
    await api("/api/logs/clear", { method: "POST" });
    setState({ logs: [], expandedLogs: new Set() });
    toast("日志已清空", { kind: "ok" });
    await refreshState({ silent: true });
  } catch (error) {
    toast(error instanceof Error && error.message ? error.message : "清空失败", { kind: "error" });
  }
}
