import { cn } from "@/lib/utils";

export const APP_NAME = typeof document !== "undefined" ? document.title || "签到台" : "签到台";

export function BrandMark({ size = 20 }: { size?: number }) {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <rect x="3.5" y="3.5" width="17" height="17" rx="5" />
        <path d="M8.4 12.4l2.6 2.6 4.6-5.2" />
      </svg>
    </span>
  );
}

export function Brand({
  className,
  asLink = true,
}: {
  className?: string;
  asLink?: boolean;
}) {
  const content = (
    <>
      <BrandMark />
      <span className="brand-name">{APP_NAME}</span>
    </>
  );
  if (!asLink) return <div className={cn("brand", className)}>{content}</div>;
  return (
    <a className={cn("brand", className)} href="#/overview">
      {content}
    </a>
  );
}
