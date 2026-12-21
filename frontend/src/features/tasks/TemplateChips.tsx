import { useEffect } from "react";
import { refreshState } from "@/app/actions";
import { toast, withLoading } from "@/app/feedback";
import { Icon } from "@/app/icons";
import type { TemplatePackage } from "@/app/types";
import { Button } from "@/components/ui/button";
import { openTemplateFlow } from "@/features/templates/actions";
import { deleteTemplate, refreshTemplateLibrary, useTemplateLibrary } from "./templates";

/** 模板区：内置 + 我的（非内置可删除） */
export function TemplateChips() {
  const library = useTemplateLibrary();
  const all: TemplatePackage[] = [...library.catalog, ...library.mine];

  useEffect(() => {
    void refreshTemplateLibrary();
  }, []);

  return (
    <div className="template-chips">
      <span className="template-label">从模板开始</span>
      {all.map((template) =>
        template.source === "builtin" ? (
          <Button
            key={`${template.source}-${template.id}`}
            variant="bare"
            className="chip chip-button"
            type="button"
            title={template.description}
            onClick={(event) => {
              const button = event.currentTarget;
              void withLoading(button, () => openTemplateFlow(template));
            }}
          >
            <Icon name="terminal" size={12} />
            <span>{template.name}</span>
          </Button>
        ) : (
          <span key={`${template.source}-${template.id}`} className="chip chip-custom">
            <Button
              variant="bare"
              className="chip-button"
              type="button"
              title={template.description}
              onClick={(event) => {
                const button = event.currentTarget;
                void withLoading(button, () => openTemplateFlow(template));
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
                void deleteTemplate(template.id)
                  .then(() =>
                    Promise.all([refreshTemplateLibrary(true), refreshState({ silent: true })]),
                  )
                  .catch((error) => toast((error as Error).message || "删除模板失败", { kind: "error" }));
              }}
            >
              <Icon name="x" size={12} />
            </Button>
          </span>
        ),
      )}
      {!all.length && !library.loading ? <span className="hint">还没有模板</span> : null}
    </div>
  );
}
