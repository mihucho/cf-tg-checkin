import type { CSSProperties } from "react";
import { Toaster as Sonner, type ToasterProps } from "sonner";
import { useAppState } from "@/app/store";

/** shadcn Sonner：顶部居中弹出，颜色跟随现有设计令牌 */
export function Toaster(props: ToasterProps) {
  const theme = useAppState((state) => state.theme);
  return (
    <Sonner
      theme={theme}
      position="top-center"
      offset={16}
      className="app-toaster"
      style={
        {
          "--normal-bg": "var(--panel)",
          "--normal-text": "var(--text)",
          "--normal-border": "var(--line)",
          "--success-bg": "var(--panel)",
          "--success-text": "var(--text)",
          "--success-border": "var(--line)",
          "--error-bg": "var(--panel)",
          "--error-text": "var(--text)",
          "--error-border": "var(--line)",
          "--info-bg": "var(--panel)",
          "--info-text": "var(--text)",
          "--info-border": "var(--line)",
          "--warning-bg": "var(--panel)",
          "--warning-text": "var(--text)",
          "--warning-border": "var(--line)",
          "--border-radius": "var(--radius)",
          "--font-family": "var(--font)",
        } as CSSProperties
      }
      {...props}
    />
  );
}
