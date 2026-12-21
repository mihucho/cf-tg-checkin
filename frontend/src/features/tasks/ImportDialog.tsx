import { createElement, useRef, useState } from "react";
import { api } from "@/app/api";
import { closeModal, openModal, toast, withLoading } from "@/app/feedback";
import { Icon } from "@/app/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { refreshState } from "./data";
import { activeTaskGroupName } from "./group";

interface ImportController {
  submit: (button: Element | null) => Promise<void>;
}

function ImportDialog({ controller }: { controller: ImportController }) {
  const [text, setText] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function submit(button: Element | null): Promise<void> {
    const value = text.trim();
    if (!value) {
      toast("先粘贴或选择要导入的 JSON", { kind: "error" });
      return;
    }
    await withLoading(button, async () => {
      try {
        const parsed = JSON.parse(value) as unknown;
        const tasks = Array.isArray(parsed) ? parsed : (parsed as { tasks?: unknown })?.tasks;
        const res = await api<{ created: number; updated?: number; skipped?: unknown[] }>("/api/tasks/import", {
          method: "POST",
          body: { tasks, group: activeTaskGroupName() || undefined },
        });
        toast(
          `导入完成：新增 ${res.created} 个，更新 ${res.updated ?? 0} 个，跳过 ${res.skipped?.length ?? 0} 个`,
          { kind: "ok" },
        );
        closeModal();
        await refreshState({ silent: true });
      } catch (error) {
        toast((error as Error).message || "导入失败", { kind: "error" });
      }
    });
  }

  controller.submit = submit;

  return (
    <div className="stack-sm">
      <p className="hint">支持本工具导出的 JSON（也接受单个任务的 JSON 数组）。重复任务默认跳过；如果重复条目带有提取规则，会把新的提取规则更新到已有任务。</p>
      <div className="input-row">
        <Button size="sm" type="button" onClick={() => fileInputRef.current?.click()}>
          <Icon name="upload" size={15} />
          <span>选择文件</span>
        </Button>
        <Input
          ref={fileInputRef}
          type="file"
          accept="application/json,.json"
          className="hidden-file"
          onChange={async (event) => {
            const file = event.currentTarget.files && event.currentTarget.files[0];
            if (!file) return;
            setText(await file.text());
          }}
        />
      </div>
      <Textarea
        className="code-input"
        rows={8}
        placeholder="把导出文件的内容粘进来，或点「选择文件」"
        spellCheck={false}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
    </div>
  );
}

/** 导入任务：粘贴 JSON 或选择文件 */
export function openImportDialog(): void {
  const controller: ImportController = { submit: async () => {} };
  openModal({
    title: "导入任务",
    body: createElement(ImportDialog, { key: `import-${Date.now()}-${Math.random()}`, controller }),
    footer: createElement(
      "div",
      { className: "dialog-actions" },
      createElement(
        Button,
        { type: "button", onClick: () => closeModal() },
        createElement(Icon, { name: "x", size: 15 }),
        "取消",
      ),
      createElement(
        Button,
        {
          type: "button",
          variant: "primary",
          onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
            void controller.submit(event.currentTarget);
          },
        },
        createElement(Icon, { name: "check", size: 15 }),
        "开始导入",
      ),
    ),
  });
}
