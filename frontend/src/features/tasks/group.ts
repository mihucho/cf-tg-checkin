import {
  activeTaskGroup as readActiveTaskGroup,
  setActiveTaskGroup as storeActiveTaskGroup,
  taskGroupList,
  tasksInGroup,
} from "@/app/actions";
import { getState } from "@/app/store";
import type { Task } from "@/app/types";

export const TASK_GROUP_KEY = "cf-tg.taskGroup.active";
export const TASK_GROUP_EVENT = "cf-tg:task-group-change";
export const UNGROUPED_KEY = "__ungrouped";

export { taskGroupList, tasksInGroup };

export interface TaskGroupItem {
  key: string;
  label: string;
  count: number;
}

export function activeTaskGroup(): string {
  return readActiveTaskGroup();
}

/** 切换选中分组，并通知任务页重新读取本地存储 */
export function setActiveTaskGroup(key: string): void {
  storeActiveTaskGroup(key);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(TASK_GROUP_EVENT));
  }
}

/** 当前选中的分组名（未分组/全部 → 空字符串），给编辑器和导入用 */
export function activeTaskGroupName(): string {
  const key = activeTaskGroup();
  return !key || key === UNGROUPED_KEY ? "" : key;
}

/** 所有命名分组，按中文拼音排序 */
export function taskGroupNames(): string[] {
  const tasks = getState().data?.tasks || [];
  return [...new Set(tasks.map((task) => (task.group || "").trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, "zh"),
  );
}
