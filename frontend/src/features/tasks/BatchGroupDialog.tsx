import { createElement, useEffect, useRef, useState } from "react";
import { closeModal, openModal, toast, withLoading } from "@/app/feedback";
import { getState } from "@/app/store";
import { Icon } from "@/app/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select";
import { batchUpdate } from "./actions";
import { taskGroupNames } from "./group";

interface BatchGroupController {
  submit: (button: Element | null) => Promise<void>;
}

function BatchGroupDialog({
  groups,
  controller,
}: {
  groups: string[];
  controller: BatchGroupController;
}) {
  const [selectValue, setSelectValue] = useState("");
  const [newGroup, setNewGroup] = useState("");
  const newInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (selectValue !== "__new") return;
    const frame = requestAnimationFrame(() => newInputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [selectValue]);

  async function submit(button: Element | null): Promise<void> {
    const group = selectValue === "__new" ? newGroup.trim() : selectValue;
    if (selectValue === "__new" && !group) {
      toast("请填写新分组名", { kind: "error" });
      return;
    }
    await withLoading(button, async () => {
      await batchUpdate({ group }, `已把所选任务设为「${group || "未分组"}」`);
      closeModal();
    });
  }

  controller.submit = submit;

  return (
    <div className="stack-sm">
      <div className="field">
        <Label htmlFor="batch-group-select">分组</Label>
        <Select
          value={toSelectValue(selectValue)}
          onValueChange={(next) => setSelectValue(fromSelectValue(next))}
        >
          <SelectTrigger id="batch-group-select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={toSelectValue("")}>未分组</SelectItem>
            {groups.map((name) => (
              <SelectItem key={name} value={name}>
                {name}
              </SelectItem>
            ))}
            <SelectItem value="__new">＋ 新建分组…</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <Input
        ref={newInputRef}
        placeholder="新分组名，例如：日常签到"
        maxLength={20}
        hidden={selectValue !== "__new"}
        value={newGroup}
        onChange={(event) => setNewGroup(event.target.value)}
      />
    </div>
  );
}

/** 把选中的任务设成同一个分组（含「未分组」和新建） */
export function openBatchGroupDialog(): void {
  const count = getState().taskSelection.size;
  const groups = taskGroupNames();
  const controller: BatchGroupController = { submit: async () => {} };
  openModal({
    title: `把 ${count} 个任务设为同一分组`,
    body: createElement(BatchGroupDialog, {
      key: `batch-group-${Date.now()}-${Math.random()}`,
      groups,
      controller,
    }),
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
        "应用",
      ),
    ),
  });
}
