import { refreshState, setTaskDetailHandler, setTaskEditorHandler } from "@/app/actions";
import { api } from "@/app/api";
import { confirmDialog, toast, withLoading } from "@/app/feedback";
import { getState, setState } from "@/app/store";
import type { Task } from "@/app/types";
import { openTaskDetail } from "./TaskDetailDialog";
import { openEditor } from "./openEditor";

export { runAll, runTick } from "@/app/actions";
export { refreshState };
export { openEditor, openTemplate } from "./openEditor";
export { openLiveRun, runTask } from "./LiveRunDialog";
export { openTaskDetail };

// 概览、日志等页面通过 app/actions 的转发入口打开任务弹窗
setTaskDetailHandler(openTaskDetail);
setTaskEditorHandler((task) => openEditor(task));

/** 复制一个任务（副本默认停用，改完再启用） */
export async function cloneTask(task: Task, button?: Element | null): Promise<void> {
  const confirmed = await confirmDialog({
    title: "复制这个任务？",
    message: `会以「${task.name}」为模板建一个副本（名字加「副本」），默认停用，方便你改完时间和目标再启用。`,
    confirmLabel: "复制任务",
  });
  if (!confirmed) return;

  await withLoadingSafe(button, async () => {
    try {
      const res = await api<{ task: { id: number; name: string } }>(
        `/api/tasks/${encodeURIComponent(String(task.id))}/clone`,
        { method: "POST" },
      );
      toast(`已复制为 #${res.task.id}「${res.task.name}」（默认停用）`, { kind: "ok" });
      await refreshState({ silent: true });
    } catch (error) {
      toast((error as Error).message || "复制失败", { kind: "error" });
    }
  });
}

export async function toggleTask(task: Task, button?: Element | null): Promise<void> {
  if (task.enabled) {
    const confirmed = await confirmDialog({
      title: "停用这个任务？",
      message: `停用后「${task.name}」不再按计划执行，配置和历史日志都保留，随时可以再启用。`,
      confirmLabel: "停用任务",
    });
    if (!confirmed) return;
  }

  await withLoadingSafe(button, async () => {
    try {
      await api(`/api/tasks/${encodeURIComponent(String(task.id))}`, {
        method: "PATCH",
        body: { enabled: !task.enabled },
      });
      toast(task.enabled ? `已停用「${task.name}」` : `已启用「${task.name}」`, { kind: "ok" });
      await refreshState({ silent: true });
    } catch (error) {
      toast((error as Error).message || "操作失败", { kind: "error" });
    }
  });
}

export async function deleteTask(task: Task): Promise<void> {
  const ok = await confirmDialog({
    title: "删除任务",
    message: `确定删除「${task.name}」？删除后无法恢复，这个任务的执行日志也会一并删掉。`,
    confirmLabel: "删除任务",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/tasks/${encodeURIComponent(String(task.id))}`, { method: "DELETE" });
    toast("任务已删除", { kind: "ok" });
    await refreshState({ silent: true });
  } catch (error) {
    toast((error as Error).message || "删除失败", { kind: "error" });
  }
}

/** 批量修改（启用/停用、分组）；成功后清空选择 */
export async function batchUpdate(body: Record<string, unknown>, successText: string): Promise<void> {
  const ids = [...getState().taskSelection];
  if (!ids.length) return;
  try {
    await api("/api/tasks/batch-update", { method: "POST", body: { ids, ...body } });
    setState({ taskSelection: new Set<number>() });
    toast(successText, { kind: "ok" });
    await refreshState({ silent: true });
  } catch (error) {
    toast((error as Error).message || "批量修改失败", { kind: "error" });
  }
}

/** 批量启用 / 停用 */
export async function batchToggleEnabled(enabled: boolean): Promise<void> {
  const count = getState().taskSelection.size;
  const confirmed = await confirmDialog({
    title: enabled ? `启用这 ${count} 个任务？` : `停用这 ${count} 个任务？`,
    message: enabled ? "启用后会按各自的排期执行。" : "停用后它们不再按计划执行，配置和历史日志都保留。",
    confirmLabel: enabled ? "全部启用" : "全部停用",
  });
  if (!confirmed) return;
  await batchUpdate({ enabled }, enabled ? `已启用 ${count} 个任务` : `已停用 ${count} 个任务`);
}

/** 批量删除（带二次确认） */
export async function deleteSelectedTasks(): Promise<void> {
  const ids = [...getState().taskSelection];
  if (!ids.length) return;
  const tasks = (getState().data?.tasks || []).filter((task) => ids.includes(task.id));
  const names = tasks
    .slice(0, 3)
    .map((task) => `「${task.name}」`)
    .join("、");
  const confirmed = await confirmDialog({
    title: `删除这 ${ids.length} 个任务？`,
    message: `${names}${tasks.length > 3 ? ` 等 ${tasks.length} 个` : ""}会被删除，它们的执行日志也会一起删掉，无法恢复。`,
    confirmLabel: `删除 ${ids.length} 个`,
    danger: true,
  });
  if (!confirmed) return;
  try {
    const res = await api<{ deleted: number }>("/api/tasks/delete-batch", {
      method: "POST",
      body: { ids },
    });
    setState({ taskSelection: new Set<number>(), taskSelectMode: false });
    toast(`已删除 ${res.deleted} 个任务`, { kind: "ok" });
    await refreshState({ silent: true });
  } catch (error) {
    toast((error as Error).message || "批量删除失败", { kind: "error" });
  }
}

/**
 * 导出任务：跟随当前选中的分组（「全部」= 导出所有）。
 * 文件名带上分组名，方便区分；分组里没有任务时直接提示，不产生空文件。
 */
export async function exportTasks(group = "", label = "全部"): Promise<void> {
  try {
    const query = group ? `?group=${encodeURIComponent(group)}` : "";
    const data = await api<{ tasks?: unknown[] }>(`/api/tasks/export${query}`);
    const count = Array.isArray(data.tasks) ? data.tasks.length : 0;
    if (!count) {
      toast(`「${label}」里没有任务，没什么可导出的`, { kind: "info" });
      return;
    }
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const suffix = group ? `-${label.replace(/[\\/:*?"<>|]/g, "_")}` : "";
    const link = document.createElement("a");
    link.href = url;
    link.download = `cf-tg-checkin-tasks${suffix}-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast(group ? `已导出「${label}」的 ${count} 个任务` : `已导出 ${count} 个任务`, { kind: "ok" });
  } catch (error) {
    toast((error as Error).message || "导出失败", { kind: "error" });
  }
}

/** withLoading 的轻量包装：允许传入 null/undefined（无按钮场景直接执行） */
async function withLoadingSafe<T>(button: Element | null | undefined, task: () => Promise<T>): Promise<T> {
  if (!button) return task();
  return withLoading(button, task);
}
