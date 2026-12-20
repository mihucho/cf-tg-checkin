import { createElement } from "react";
import { toast as sonnerToast } from "sonner";
import { Icon } from "@/app/icons";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { getState, setState, type ModalState, type ToastKind } from "@/app/store";

let modalId = 0;
const modalRestoreFocus = new Map<number, HTMLElement | null>();

/** 统一反馈入口：底层走 shadcn Sonner Toast */
export function toast(
  message: unknown,
  { kind = "info", duration = 4200 }: { kind?: ToastKind; duration?: number } = {},
): string | number {
  const text = String(message ?? "");
  const options = { duration };
  if (kind === "ok") return sonnerToast.success(text, options);
  if (kind === "error") return sonnerToast.error(text, options);
  return sonnerToast.info(text, options);
}

export function openModal(modal: Omit<ModalState, "id">): number {
  if (getState().modal) closeModal(true);
  const restoreFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const id = ++modalId;
  modalRestoreFocus.set(id, restoreFocus);
  setState({ modal: { ...modal, id } });
  return id;
}

export function closeModal(inside = false): void {
  const modal = getState().modal;
  if (!modal) return;
  const restoreFocus = modalRestoreFocus.get(modal.id) || null;
  modalRestoreFocus.delete(modal.id);
  setState({ modal: null });
  if (restoreFocus?.isConnected) restoreFocus.focus({ preventScroll: true });
  if (!inside) modal.onClose?.();
}

export async function copyText(text: unknown, hint = "已复制"): Promise<boolean> {
  const value = String(text ?? "");
  if (!value) return false;

  if (typeof navigator !== "undefined" && navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(value);
      toast(hint, { kind: "ok" });
      return true;
    } catch {
      /* 落到 execCommand */
    }
  }

  try {
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.left = "0";
    area.style.opacity = "0";
    document.body.append(area);

    const selection = document.getSelection();
    const previousRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    area.select();
    area.setSelectionRange(0, value.length);
    const ok = document.execCommand("copy");
    area.remove();
    if (previousRange && selection) {
      selection.removeAllRanges();
      selection.addRange(previousRange);
    }
    if (ok) {
      toast(hint, { kind: "ok" });
      return true;
    }
  } catch {
    /* 落到手动弹窗 */
  }

  const selectArea = (node: HTMLTextAreaElement | null) => {
    if (!node) return;
    requestAnimationFrame(() => {
      node.focus();
      node.select();
    });
  };
  openModal({
    title: "复制这段内容",
    body: createElement(
      "div",
      { className: "stack-sm" },
      createElement("p", { className: "hint" }, "浏览器不允许自动复制，选中后按 ⌘/Ctrl+C 即可。"),
      createElement(Textarea, {
        className: "code-input",
        rows: 4,
        readOnly: true,
        defaultValue: value,
        ref: selectArea,
      }),
    ),
    footer: createElement(
      "div",
      { className: "dialog-actions" },
      createElement(Button, { type: "button", variant: "primary", onClick: () => closeModal() }, "关闭"),
    ),
  });
  return false;
}

export function confirmDialog({
  title,
  message,
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = false,
}: {
  title: string;
  message: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const footer = createElement(
      "div",
      { className: "dialog-actions" },
      createElement(
        Button,
        {
          type: "button",
          onClick: () => {
            finish(false);
            closeModal(true);
          },
        },
        createElement(Icon, { name: "x", size: 15 }),
        cancelLabel,
      ),
      createElement(
        Button,
        {
          type: "button",
          variant: danger ? "danger" : "primary",
          onClick: () => {
            finish(true);
            closeModal(true);
          },
        },
        createElement(Icon, { name: danger ? "alert" : "check", size: 15 }),
        confirmLabel,
      ),
    );
    openModal({
      title,
      body: createElement("p", { className: "dialog-text" }, message),
      footer,
      showCloseButton: false,
      onClose: () => finish(false),
    });
    requestAnimationFrame(() => {
      const button = document.querySelector<HTMLElement>(".dialog-foot button:last-child");
      button?.focus();
    });
  });
}

export async function withLoading<T>(
  button: Element | null | undefined,
  task: () => Promise<T>,
): Promise<T> {
  if (!(button instanceof HTMLElement)) return task();
  const wasDisabled = "disabled" in button ? Boolean((button as HTMLButtonElement).disabled) : false;
  (button as HTMLButtonElement).disabled = true;
  button.dataset.loading = "1";
  button.setAttribute("aria-busy", "true");
  const spinner = document.createElement("span");
  spinner.className = "spinner";
  spinner.setAttribute("aria-hidden", "true");
  button.prepend(spinner);
  try {
    return await task();
  } finally {
    spinner.remove();
    delete button.dataset.loading;
    button.removeAttribute("aria-busy");
    (button as HTMLButtonElement).disabled = wasDisabled;
  }
}
