import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { cn } from "@/lib/utils";
import { Icon } from "@/app/icons";
import { Button } from "@/components/ui/button";

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogPortal = DialogPrimitive.Portal;
export const DialogClose = DialogPrimitive.Close;

export const DialogOverlay = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay ref={ref} className={cn("overlay", className)} {...props} />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

export const DialogContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    size?: "md" | "lg";
  }
>(({ className, children, size = "md", ...props }, ref) => {
  React.useEffect(() => {
    document.body.classList.add("is-locked");
    return () => document.body.classList.remove("is-locked");
  }, []);

  const { onOpenAutoFocus, onCloseAutoFocus, ...contentProps } = props;

  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="overlay">
        <DialogPrimitive.Content
          ref={ref}
          className={cn("dialog", size === "lg" && "dialog-wide", className)}
          onOpenAutoFocus={(event) => {
            onOpenAutoFocus?.(event);
            if (event.defaultPrevented) return;
            const root =
              event.currentTarget instanceof HTMLElement
                ? event.currentTarget
                : document.querySelector<HTMLElement>('[role="dialog"]');
            const autofocus = root?.querySelector<HTMLElement>("[data-autofocus]");
            if (autofocus) {
              event.preventDefault();
              autofocus.focus();
            }
          }}
          onCloseAutoFocus={(event) => {
            onCloseAutoFocus?.(event);
            // 焦点由 closeModal() 统一恢复，避免弹窗替换时旧弹窗把焦点抢回页面根节点
            if (!event.defaultPrevented) event.preventDefault();
          }}
          {...contentProps}
        >
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Overlay>
    </DialogPrimitive.Portal>
  );
});
DialogContent.displayName = DialogPrimitive.Content.displayName;

export const DialogTitle = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title ref={ref} className={cn("dialog-title", className)} {...props} />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

export const DialogDescription = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description ref={ref} className={cn("dialog-text", className)} {...props} />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

interface DialogHeadProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  title: React.ReactNode;
  extra?: React.ReactNode;
  showCloseButton?: boolean;
}

export function DialogHead({ title, extra, showCloseButton = true, className, ...props }: DialogHeadProps) {
  return (
    <div className={cn("dialog-head", className)} {...props}>
      <DialogTitle>{title}</DialogTitle>
      {extra || showCloseButton ? (
        <div className="dialog-head-right">
          {extra}
          {showCloseButton ? (
            <DialogPrimitive.Close asChild>
              <Button variant="icon" type="button" aria-label="关闭">
                <Icon name="x" size={16} />
              </Button>
            </DialogPrimitive.Close>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function DialogBody({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("dialog-body", className)} {...props} />;
}

export function DialogFooter({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("dialog-foot", className)} {...props} />;
}

export interface AppDialogProps {
  open: boolean;
  title: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  size?: "md" | "lg";
  headerExtra?: React.ReactNode;
  onOpenChange?: (open: boolean) => void;
  onClose?: () => void;
  showCloseButton?: boolean;
}

export function AppDialog({
  open,
  title,
  children,
  footer,
  size = "md",
  headerExtra,
  onOpenChange,
  onClose,
  showCloseButton = true,
}: AppDialogProps) {
  const handleOpenChange = (next: boolean) => {
    onOpenChange?.(next);
    if (!next) onClose?.();
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {open ? (
        <DialogContent size={size}>
          <DialogPrimitive.Description className="sr-only">对话框内容</DialogPrimitive.Description>
          <DialogHead title={title} extra={headerExtra} showCloseButton={showCloseButton} />
          <DialogBody>{children}</DialogBody>
          {footer ? <DialogFooter>{footer}</DialogFooter> : null}
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
