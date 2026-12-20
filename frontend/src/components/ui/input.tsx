import * as React from "react";
import { cn } from "@/lib/utils";

interface InputProps extends React.ComponentProps<"input"> {
  /** 前置图标（渲染在输入框内部左侧） */
  icon?: React.ReactNode;
  /** 带图标时给外层容器附加的类名 */
  wrapClassName?: string;
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type = "text", icon, wrapClassName, ...props }, ref) => {
    if (!icon) {
      return <input ref={ref} type={type} className={cn("input", className)} {...props} />;
    }
    return (
      <span className={cn("input-wrap", wrapClassName)}>
        <span className="input-icon" aria-hidden="true">
          {icon}
        </span>
        <input ref={ref} type={type} className={cn("input", className)} {...props} />
      </span>
    );
  },
);
Input.displayName = "Input";
