import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

export const buttonVariants = cva("", {
  variants: {
    variant: {
      outline: "btn",
      primary: "btn btn-primary",
      ghost: "btn btn-ghost",
      subtle: "btn btn-subtle",
      danger: "btn btn-danger",
      icon: "btn btn-icon",
      iconRun: "btn btn-icon is-run",
      iconStop: "btn btn-icon is-stop",
      bare: "",
    },
    size: {
      md: "",
      sm: "btn-sm",
      xs: "btn-xs",
      icon: "btn-icon",
    },
  },
  defaultVariants: {
    variant: "outline",
    size: "md",
  },
});

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  loading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, loading = false, disabled, type, children, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    const content = loading && !asChild ? (
      <>
        <span className="spinner" aria-hidden="true" />
        {children}
      </>
    ) : (
      children
    );
    return (
      <Comp
        ref={ref}
        type={asChild ? type : type || "button"}
        className={cn(buttonVariants({ variant, size }), className)}
        disabled={asChild ? undefined : disabled || loading}
        aria-busy={loading || undefined}
        data-loading={loading ? "1" : undefined}
        {...props}
      >
        {content}
      </Comp>
    );
  },
);
Button.displayName = "Button";
