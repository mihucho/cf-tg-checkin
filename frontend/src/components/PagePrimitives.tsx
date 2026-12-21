import type { ReactNode } from "react";
import { Icon, type IconName } from "@/app/icons";
import { cn } from "@/lib/utils";

export function PageHead({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode[];
}) {
  return (
    <div className="page-head">
      <div className="page-head-text">
        {eyebrow ? <span className="eyebrow">{eyebrow}</span> : null}
        <h1 className="page-title">{title}</h1>
        {description ? <p className="page-desc">{description}</p> : null}
      </div>
      {actions?.length ? <div className="page-actions">{actions}</div> : null}
    </div>
  );
}

export function SectionCard({
  title,
  description,
  actions,
  children,
  className,
  id,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode[];
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section className={cn("card", className)} id={id}>
      {title ? (
        <header className="card-head">
          <div className="card-head-text">
            <h2 className="card-title">{title}</h2>
            {description ? <p className="card-desc">{description}</p> : null}
          </div>
          {actions?.length ? <div className="card-actions">{actions}</div> : null}
        </header>
      ) : null}
      <div className="card-body">{children}</div>
    </section>
  );
}

export interface CountSummaryItem {
  label: string;
  value: ReactNode;
}

/**
 * 数量汇总条：页签内容顶部统一使用的「标签 + 数字」组件。
 * @param items 数量项（label 唯一，value 交给 `.num` 等宽数字样式）
 * @param label 无障碍分组名称
 */
export function CountSummary({ items, label }: { items: CountSummaryItem[]; label?: string }) {
  return (
    <dl className="count-summary" aria-label={label}>
      {items.map((item) => (
        <div className="count-summary-item" key={item.label}>
          <dt className="count-summary-label">{item.label}</dt>
          <dd className="count-summary-value num">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Banner({
  kind,
  children,
  id,
  hidden,
}: {
  kind: "warn" | "fail" | "info";
  children: ReactNode;
  id?: string;
  hidden?: boolean;
}) {
  return (
    <div className={`banner banner-${kind}`} id={id} hidden={hidden} role="status">
      <Icon name={kind === "info" ? "info" : "alert"} size={15} />
      <div className="banner-text">{children}</div>
    </div>
  );
}

export function EmptyState({
  iconName = "list",
  title,
  text,
  actions = [],
  inline = false,
}: {
  iconName?: IconName;
  title: string;
  text?: string | null;
  actions?: ReactNode[];
  inline?: boolean;
}) {
  return (
    <div className={cn("empty", inline && "empty-inline")}>
      <span className="empty-icon">
        <Icon name={iconName} size={18} />
      </span>
      <p className="empty-title">{title}</p>
      {text ? <p className="empty-text">{text}</p> : null}
      {actions.length ? <div className="empty-actions">{actions}</div> : null}
    </div>
  );
}
