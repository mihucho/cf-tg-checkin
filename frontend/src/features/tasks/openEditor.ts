import { api } from "@/app/api";
import { toast } from "@/app/feedback";
import { getState } from "@/app/store";
import type { Task } from "@/app/types";
import { refreshState } from "./data";
import { activeTaskGroupName } from "./group";
import { openTaskEditor } from "./TaskEditorDialog";
import type { TaskTemplateDef } from "./templates";

/** 套用模板：解析指令文本后打开一个预填好的新建任务编辑器 */
export async function openTemplate(template: TaskTemplateDef): Promise<void> {
  const settings = getState().data?.settings || {};
  const prefix = String(settings.triggerPrefix || "").trim();
  const text = prefix ? `${prefix} ${template.command}` : template.command;
  try {
    const parsed = await api<{ ok?: boolean; error?: string; task?: Record<string, unknown> }>(
      "/api/trigger/parse",
      { method: "POST", body: { text } },
    );
    if (!parsed || parsed.ok === false) {
      toast(parsed?.error || "模板解析失败", { kind: "error" });
      return;
    }
    void api("/api/events", { method: "POST", body: { name: "template_used" } }).catch(() => undefined);
    const draft = {
      ...(parsed.task || {}),
      id: 0,
      name: template.name,
      target: { kind: "user", id: "" },
    } as Task;
    openTaskEditor({
      task: draft,
      defaultGroup: activeTaskGroupName(),
      defaultTarget: String(settings.defaultTarget || ""),
      onSaved: async () => {
        await refreshState({ silent: true });
      },
      onApplyTemplate: (next) => {
        void openTemplate(next);
      },
    });
  } catch (error) {
    toast((error as Error).message || "模板解析失败", { kind: "error" });
  }
}

export function openEditor(task?: Task | null): void {
  const settings = getState().data?.settings || {};
  openTaskEditor({
    task,
    defaultGroup: task ? "" : activeTaskGroupName(),
    defaultTarget: String(settings.defaultTarget || ""),
    onSaved: async () => {
      await refreshState({ silent: true });
    },
    onApplyTemplate: (template) => {
      void openTemplate(template);
    },
  });
}
