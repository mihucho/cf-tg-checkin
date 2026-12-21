import { getState } from "@/app/store";
import type { Task } from "@/app/types";
import { openTemplateFlow, openTemplateFromTaskDialog } from "@/features/templates/actions";
import { refreshState } from "./data";
import { activeTaskGroupName } from "./group";
import { openTaskEditor } from "./TaskEditorDialog";

export { openTemplateFlow as openTemplate } from "@/features/templates/actions";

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
      void openTemplateFlow(template);
    },
    onSaveAsTemplate: (current) => {
      void openTemplateFromTaskDialog(current, "save");
    },
  });
}
