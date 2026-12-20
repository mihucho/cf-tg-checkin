import { createElement, useEffect, useRef, useState } from "react";
import { api } from "@/app/api";
import { closeModal, openModal, toast, withLoading } from "@/app/feedback";
import { Icon } from "@/app/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { refreshState } from "./data";
import { activeTaskGroup, setActiveTaskGroup, UNGROUPED_KEY, type TaskGroupItem } from "./group";

interface RenameController {
  submit: () => Promise<void>;
}

function GroupRenameDialog({ item, controller }: { item: TaskGroupItem; controller: RenameController }) {
  const isUngrouped = item.key === UNGROUPED_KEY;
  const from = isUngrouped ? "" : item.key;
  const [value, setValue] = useState(isUngrouped ? "" : item.key);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  async function submit(): Promise<void> {
    const to = value.trim();
    if (!to) {
      toast("新分组名不能为空", { kind: "error" });
      inputRef.current?.focus();
      return;
    }
    if (to === from) {
      toast("名字没变", { kind: "info" });
      return;
    }
    try {
      const res = await api<{ updated: number }>("/api/tasks/group-rename", {
        method: "POST",
        body: { from, to },
      });
      closeModal();
      // 改的是当前选中的分组 → 选中跟着换成新名字
      if (activeTaskGroup() === (isUngrouped ? UNGROUPED_KEY : from)) setActiveTaskGroup(to);
      toast(`已把 ${res.updated} 个任务改到「${to}」`, { kind: "ok" });
      await refreshState({ silent: true });
    } catch (error) {
      toast((error as Error).message || "重命名失败", { kind: "error" });
    }
  }

  controller.submit = submit;

  return (
    <div className="stack-sm">
      <p className="hint">
        {item.count
          ? `${item.count} 个任务会一起改名。${isUngrouped ? "改名后它们就不再是「未分组」。" : ""}`
          : "这个分组下暂时没有任务。"}
      </p>
      <div className="field">
        <Label htmlFor="group-rename-input">新分组名</Label>
        <Input
          ref={inputRef}
          id="group-rename-input"
          value={value}
          placeholder="例如：日常签到"
          maxLength={20}
          autoComplete="off"
          onChange={(event) => setValue(event.target.value)}
        />
      </div>
    </div>
  );
}

/**
 * 重命名分组：把这个分组下的任务一次性改成新名字。
 * 「未分组」也能改 —— 相当于给所有还没分组的任务统一指定一个分组。
 */
export function openGroupRename(item: TaskGroupItem): void {
  const isUngrouped = item.key === UNGROUPED_KEY;
  const controller: RenameController = { submit: async () => {} };
  openModal({
    title: isUngrouped ? "给未分组的任务命名" : `重命名分组「${item.label}」`,
    body: createElement(GroupRenameDialog, {
      key: `group-rename-${Date.now()}-${Math.random()}`,
      item,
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
            const button = event.currentTarget;
            void withLoading(button, () => controller.submit());
          },
        },
        createElement(Icon, { name: "check", size: 15 }),
        isUngrouped ? "全部分到这个分组" : "重命名",
      ),
    ),
  });
}
