import { useAppState } from "@/app/store";
import { Icon } from "@/app/icons";
import type { TaskTemplate } from "@/app/types";
import { withLoading } from "@/app/feedback";
import { Button } from "@/components/ui/button";
import { openTemplate } from "./openEditor";
import { removeTemplate, TASK_TEMPLATES, type TaskTemplateDef } from "./templates";

/** 模板区：内置 + 自定义（自定义可删除） */
export function TemplateChips() {
  const serverTemplates = useAppState((state) => state.data?.settings?.templates);
  const custom: TaskTemplate[] = Array.isArray(serverTemplates)
    ? serverTemplates.filter((item): item is TaskTemplate => Boolean(item && item.command))
    : [];
  const all: TaskTemplateDef[] = [...TASK_TEMPLATES, ...custom.map((item) => ({ ...item, custom: true }))];

  return (
    <div className="template-chips">
      <span className="template-label">从模板开始</span>
      {all.map((template) =>
        template.custom ? (
          <span key={template.id} className="chip chip-custom">
            <Button
              variant="bare"
              className="chip-button"
              type="button"
              title={template.command}
              onClick={(event) => {
                const button = event.currentTarget;
                void withLoading(button, () => openTemplate(template));
              }}
            >
              <Icon name="terminal" size={12} />
              <span>{template.name}</span>
            </Button>
            <Button
              variant="bare"
              className="chip-remove"
              type="button"
              aria-label={`删除模板 ${template.name}`}
              onClick={() => {
                void removeTemplate(template.id);
              }}
            >
              <Icon name="x" size={12} />
            </Button>
          </span>
        ) : (
          <Button
            key={template.id}
            variant="bare"
            className="chip chip-button"
            type="button"
            title={template.desc}
            onClick={(event) => {
              const button = event.currentTarget;
              void withLoading(button, () => openTemplate(template));
            }}
          >
            <Icon name="terminal" size={12} />
            <span>{template.name}</span>
          </Button>
        ),
      )}
    </div>
  );
}
